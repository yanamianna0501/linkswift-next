//go:build integration

package integration

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func expectDenied(t *testing.T, h *host, target, mirror, dir, name string) {
	t.Helper()
	id := uuid()
	spec := map[string]any{"jobId": uuid(), "provider": "mockdrive", "fileId": "tiny", "fileName": name,
		"expectedBytes": nil, "expectedSha256": nil, "conflictPolicy": "overwrite"}
	if dir != "" {
		spec["saveDir"] = dir
	}
	src := map[string]any{"url": target, "headers": []string{}, "cookies": []cookie{}}
	if mirror != "" {
		src["mirrors"] = []string{mirror}
	}
	body, err := json.Marshal(map[string]any{"v": 1, "op": "submit", "id": id, "spec": spec, "source": src})
	if err != nil {
		t.Fatal(err)
	}
	h.send(t, frame(body))
	if reply := h.reply(t, id); reply.OK || reply.Error != "DENIED" {
		t.Fatalf("%s / %s: %+v", target, mirror, reply)
	}
}

func TestNativeStrictByDefault(t *testing.T) {
	state, dir := t.TempDir(), t.TempDir()
	h := startHostWithFlags(t, state, dir, "chrome-extension://lakgfcambkjdcmijdbbphbnjicfcgpfo/")
	for _, target := range []string{"http://127.1.2.3", "http://[::1]", "https://a.localhost.", "http://10.1.2.3", "http://169.254.169.254", "http://[fc00::1]"} {
		expectDenied(t, h, target, "", "", "file")
		expectDenied(t, h, "https://example.test", target, "", "file")
	}
	h.request(t, "set_config", map[string]any{"config": map[string]string{"maxBytesPerSec": "1"}})
	config := filepath.Join(state, "config.json")
	before, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"config.json", ".lock", uuid() + ".json"} {
		expectDenied(t, h, "https://example.test", "", state, name)
	}
	expectDenied(t, h, "https://example.test", "", filepath.Join(dir, ".linkswift-parts"), "file")
	if after, err := os.ReadFile(config); err != nil || string(after) != string(before) {
		t.Fatal("config changed", err)
	}
}

func TestProxyRedirectPolicyAndPrivateOptIn(t *testing.T) {
	var hits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Host == "public.test" {
			w.Header().Set("Location", "http://10.0.0.1/private")
			w.WriteHeader(http.StatusFound)
			return
		}
		if r.Host != "10.0.0.1" {
			t.Errorf("unexpected target %q", r.Host)
		}
		w.Write([]byte("abc"))
	}))
	defer proxy.Close()
	f := fixture{ID: "abc", Name: "test.txt", Size: "3", SHA256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
	strict := startHostWithFlags(t, t.TempDir(), t.TempDir(), "--proxy", proxy.URL)
	expectDenied(t, strict, "http://10.0.0.1", "", "", "file")
	id := strict.submit(t, f, at("http://public.test/file"))
	if result := strict.wait(t, id, "failed"); result.Error != "DENIED" || hits.Load() != 1 {
		t.Fatal(result, hits.Load())
	}
	dir := t.TempDir()
	allowed := startHostWithFlags(t, t.TempDir(), dir, "--allow-private-network", "--proxy", proxy.URL)
	expectDenied(t, allowed, "http://127.0.0.1", "", "", "file")
	id = allowed.submit(t, f, at("http://public.test/file"))
	assertPublished(t, dir, f, allowed.wait(t, id, "completed"))
}
