//go:build integration

package integration

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func submitOptions(t *testing.T, h *host, f fixture, url string, mirrors []string, policy string, digest hash) string {
	t.Helper()
	id := uuid()
	h.request(t, "submit", map[string]any{
		"spec": map[string]any{"jobId": id, "provider": "mockdrive", "fileId": f.ID, "fileName": f.Name,
			"expectedBytes": f.Size, "expectedSha256": f.SHA256, "expectedHash": digest, "priority": "high", "conflictPolicy": policy},
		"source": map[string]any{"url": url, "mirrors": append([]string{}, mirrors...),
			"headers": [][]string{{"authorization", "Bearer mock_access_token"}, {"referer", "https://private.invalid/"}, {"user-agent", "MirrorTest"}},
			"cookies": []cookie{{Name: "mock_session", Value: "classroom"}}},
	})
	return id
}

func TestMirrorFailoverAndVerification(t *testing.T) {
	d := startDrive(t, 0)
	f := d.fixture(t, "tiny")
	for _, tc := range []struct {
		mode     string
		expected hash
	}{
		{"range&outage=probe", hash{"sha1", "3b0b7231fb119afcafae4bec7f81ec103979aebb"}},
		{"range&outage=transfer", hash{"md5", "10df5109c5dfa4d320d068396da4806f"}},
		{"rate-limited", hash{"sha256", f.SHA256}},
		{"short-body", hash{"sha1", "3b0b7231fb119afcafae4bec7f81ec103979aebb"}},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			dir := t.TempDir()
			h := startHost(t, t.TempDir(), dir)
			scenario := uuid()
			suffix := "&scenario=" + scenario
			// Same-origin fallback requires credentials. The final origin must get none.
			id := submitOptions(t, h, f, d.url(f.ID, tc.mode)+suffix, []string{d.url(f.ID, "range") + "&auth=all&outage=probe" + suffix, d.CrossOrigin + "/files/tiny?case=range" + suffix}, "rename", tc.expected)
			s := h.wait(t, id, "completed")
			assertPublished(t, dir, f, s)
			if s.VerifiedHash == nil || *s.VerifiedHash != tc.expected || s.Priority != "high" || s.ConflictPolicy != "rename" {
				t.Fatal(s)
			}
			var second, cross bool
			for _, r := range d.records(t).Requests {
				if r.Query["scenario"] != scenario {
					continue
				}
				if r.Cross {
					cross = true
					if r.Headers["cookie"] != "" || r.Headers["authorization"] != "" || r.Headers["referer"] != "" || r.Headers["user-agent"] != "MirrorTest" {
						t.Fatalf("cross-origin headers %v", r.Headers)
					}
				} else if r.Query["auth"] == "all" {
					second = true
				}
			}
			if !second || !cross {
				t.Fatal("did not rotate through both mirrors")
			}
		})
	}
}

func TestConflictPoliciesAndHistory(t *testing.T) {
	d := startDrive(t, 0)
	dir, state := t.TempDir(), t.TempDir()
	h := startHost(t, state, dir)
	f := d.fixture(t, "multi")
	digest := hash{"md5", "330b9d495a9b243154944ae418fd1f35"}
	url := d.url(f.ID, "ignore-range")
	first := submitOptions(t, h, f, url, nil, "rename", digest)
	assertPublished(t, dir, f, h.wait(t, first, "completed"))
	before := len(d.records(t).Requests)
	skipped := submitOptions(t, h, f, url, nil, "skip", digest)
	s := h.wait(t, skipped, "completed")
	assertPublished(t, dir, f, s)
	if !s.SkippedExisting || s.VerifiedHash == nil || *s.VerifiedHash != digest || len(d.records(t).Requests) != before {
		t.Fatal("skip downloaded or omitted verification", s)
	}
	path := filepath.Join(dir, f.Name)
	original, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, make([]byte, original.Size()), 0600); err != nil {
		t.Fatal(err)
	}
	fallback := submitOptions(t, h, f, url, nil, "skip", digest)
	if s = h.wait(t, fallback, "completed"); s.SkippedExisting {
		t.Fatal("skipped corrupt file")
	}
	renamed := f
	renamed.Name = strings.TrimSuffix(f.Name, ".bin") + " (1).bin"
	assertPublished(t, dir, renamed, s)
	if data, err := os.ReadFile(path); err != nil || data[5] != 0 {
		t.Fatal("skip modified existing file", err)
	}
	replaced := submitOptions(t, h, f, url, nil, "overwrite", digest)
	published := h.wait(t, replaced, "completed")
	assertPublished(t, dir, f, published)
	if now, err := os.Stat(path); err != nil || os.SameFile(original, now) {
		t.Fatal("overwrite did not replace the original entry")
	}
	bad := submitOptions(t, h, f, url, nil, "overwrite", hash{"sha1", strings.Repeat("0", 40)})
	if s = h.wait(t, bad, "failed"); s.Error != "HASH_MISMATCH" || s.VerifiedHash != nil || findPart(t, bad, dir) != "" {
		t.Fatal(s)
	}
	count := h.request(t, "clear_history", map[string]any{}).Cleared
	if count == nil || *count != 4 || h.get(t, bad).Phase != "failed" {
		t.Fatal("incorrect history deletion", count)
	}
	assertPublished(t, dir, f, published)
}

func TestHostConfigAndBulkPause(t *testing.T) {
	version, err := exec.Command(hostBinary, "--version").Output()
	if err != nil || strings.TrimSpace(string(version)) != "0.1.2" {
		t.Fatal(string(version), err)
	}
	if err = exec.Command(hostBinary, "--proxy", "socks5://user:pass@localhost").Run(); err == nil {
		t.Fatal("accepted proxy credentials")
	}
	d := startDrive(t, 0)
	dir, state := t.TempDir(), t.TempDir()
	h := &host{process: startProcess(t, readFrame, hostBinary, "--state-dir", state, "--download-dir", dir, "--proxy", "socks5://localhost:1080")}
	if c := h.request(t, "get_config", map[string]any{}).Config; c["proxyUrl"] != "socks5://localhost:1080" {
		t.Fatal(c)
	}
	config := func(patch map[string]string) { h.request(t, "set_config", map[string]any{"config": patch}) }
	config(map[string]string{"proxyUrl": "", "concurrencyPreset": "conservative", "maxBytesPerSec": "1"})
	f := d.fixture(t, "tiny")
	url := d.url(f.ID, "ignore-range")
	a, b := h.submit(t, f, at(url)), h.submit(t, f, at(url))
	h.wait(t, a, "downloading")
	if s := h.request(t, "set_priority", map[string]any{"priority": "high", "jobId": a}).Snapshot; s.Priority != "high" {
		t.Fatal(s)
	}
	start := time.Now()
	n := h.request(t, "pause_all", map[string]any{}).Affected
	if n == nil || *n != 2 || time.Since(start) > 2*time.Second || h.get(t, b).Phase != "paused" {
		t.Fatal("pause_all failed", n)
	}
	h.request(t, "cancel", map[string]any{"jobId": b})
	if n = h.request(t, "clear_history", map[string]any{}).Cleared; n == nil || *n != 1 {
		t.Fatal(n)
	}
	if err := h.input.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
	h = startHost(t, state, dir)
	if c := h.request(t, "get_config", map[string]any{}).Config; c["maxBytesPerSec"] != "1" || c["concurrencyPreset"] != "conservative" || c["proxyUrl"] != "" {
		t.Fatal(c)
	}
	if s := h.get(t, a); s.Phase != "paused" || s.Priority != "high" {
		t.Fatal(s)
	}
	h.request(t, "resume", map[string]any{"jobId": a, "source": at(url)})
	h.wait(t, a, "downloading")
	config(map[string]string{"maxBytesPerSec": "0", "concurrencyPreset": "aggressive"})
	assertPublished(t, dir, f, h.wait(t, a, "completed"))
}
