package queue

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

func rpc(t *testing.T, e *Engine, req ipc.Request) ipc.Reply {
	t.Helper()
	req.V, req.ID = 1, testID
	var reply ipc.Reply
	s := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
	defer s.Close()
	s.Handle(req)
	if !reply.ValidFor(req) {
		t.Fatalf("invalid response to %s: %+v", req.Op, reply)
	}
	return reply
}

func finished(t *testing.T, j *job) ipc.Snapshot {
	t.Helper()
	j.mu.Lock()
	run := j.result
	if run == nil {
		defer j.mu.Unlock()
		return j.snapshot()
	}
	j.mu.Unlock()
	receive(t, run.done)
	return run.snapshot
}

func TestDiskPreflightPrecedesPartReplacement(t *testing.T) {
	e := testEngine(t)
	const margin = 4 << 20
	original := availableBytes
	defer func() { availableBytes = original }()
	staging, err := e.stagingDir(e.output, false)
	if err != nil {
		t.Fatal(err)
	}
	part := filepath.Join(staging, testID+".part")
	if err := os.WriteFile(part, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	availableBytes = func(dir string) (uint64, error) {
		if dir != staging {
			t.Errorf("wrong destination volume %s", dir)
		}
		return margin + 2, nil
	}
	if f := checkSpace(part, 5, 3); f != nil {
		t.Fatal("did not account for existing part", f)
	}
	if f := checkSpace(part, -1, 0); f != nil {
		t.Fatal(f)
	}
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, ContentLength: 6, Body: io.NopCloser(strings.NewReader("123456"))}, nil
	})
	j, code := e.submit(ipc.Spec{JobID: testID, FileName: "out"}, ipc.Source{URL: "https://a.test/"})
	if code != "" {
		t.Fatal(code)
	}
	s := finished(t, j)
	if s.Phase != "failed" || s.Error == nil || *s.Error != "DISK_FULL" {
		t.Fatal(s)
	}
	if b, err := os.ReadFile(part); err != nil || string(b) != "old" {
		t.Fatal("part truncated", err)
	}
}

func TestRevealOnlyPublishedJobAndSkipBySize(t *testing.T) {
	e := testEngine(t)
	name := "file with spaces.txt"
	path := filepath.Join(e.output, name)
	if err := os.WriteFile(path, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	calls := 0
	e.revealRunner = func(_ context.Context, cmd string, args ...string) error { calls++; return nil }
	req := ipc.Request{Op: "reveal_in_folder", JobID: testID}
	if r := rpc(t, e, req); r.Error != "NOT_FOUND" {
		t.Fatal(r)
	}
	e.jobs[otherID] = newJob(paused(otherID, e.output), 1)
	if r := rpc(t, e, ipc.Request{Op: req.Op, JobID: otherID}); r.Error != "CONFLICT" {
		t.Fatal(r)
	}
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		t.Error("skip contacted network")
		return nil, io.EOF
	})
	n := ipc.UInt(3)
	j, code := e.submit(ipc.Spec{JobID: testID, FileName: name, ExpectedBytes: &n, ConflictPolicy: ipc.Skip}, ipc.Source{URL: "https://example.test"})
	if code != "" {
		t.Fatal(code)
	}
	s := finished(t, j)
	if !s.SkippedExisting || s.SHA256 == nil || s.Phase != "completed" {
		t.Fatal(s)
	}
	if r := rpc(t, e, req); r.Revealed == nil || *r.Revealed != path {
		t.Fatal(r)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if r := rpc(t, e, req); r.Error != "NOT_FOUND" || calls != 1 {
		t.Fatal(r, calls)
	}
	if r := rpc(t, e, ipc.Request{Op: "clear_history"}); r.Cleared == nil || *r.Cleared != 1 || e.jobs[otherID] == nil {
		t.Fatal(r)
	}
}

func TestPriorityRoundRobinAndLivePromotion(t *testing.T) {
	s := newScheduler()
	s.configure(policy.Limits{Global: 1, Job: 1, Origin: 1})
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	release := s.acquire(ctx, "blocker", "origin", nil)
	started := make(chan string, 8)
	next := make(chan struct{}, 1)
	var wg sync.WaitGroup
	for i, id := range []string{"normal", "a", "a", "normal", "b", "b"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.do(ctx, id, "origin", func() {
				started <- id
				select {
				case <-ctx.Done():
				case <-next:
				}
			})
		}()
		for {
			s.mu.Lock()
			total := 0
			for _, el := range s.pending {
				total += len(el.Value.(*readyJob).attempts)
			}
			s.mu.Unlock()
			if total == i+1 {
				break
			}
			if ctx.Err() != nil {
				t.Fatal("timeout waiting for admission")
			}
			time.Sleep(time.Millisecond)
		}
	}
	s.priority("a", true)
	s.priority("b", true)
	release()
	for _, want := range []string{"a", "b", "a", "b", "normal", "normal"} {
		if got := receive(t, started); got != want {
			t.Fatalf("got %s want %s", got, want)
		}
		next <- struct{}{}
	}
	wg.Wait()
}

func TestPresetChangeWakesPendingWork(t *testing.T) {
	s := newScheduler()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := make(chan struct{}, 48)
	var wg sync.WaitGroup
	s.configure(policy.Preset(ipc.Conservative))
	for i := range 4 {
		for range 12 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				s.do(ctx, fmt.Sprint(i), fmt.Sprint(i/2), func() { started <- struct{}{}; <-ctx.Done() })
			}()
		}
	}
	for i, preset := range []ipc.ConcurrencyPreset{ipc.Conservative, ipc.Balanced, ipc.Aggressive} {
		s.configure(policy.Preset(preset))
		for range 8 {
			receive(t, started)
		}
		s.mu.Lock()
		if s.active != 8*(i+1) || s.jobs["0"] != 2*(i+1) || s.origins["0"] != 4*(i+1) {
			t.Errorf("limits %s: %v %v %v", preset, s.active, s.jobs, s.origins)
		}
		s.mu.Unlock()
	}
	s.configure(policy.Preset(ipc.Conservative))
	cancel()
	wg.Wait()
	if s.active != 0 || len(s.pending) != 0 {
		t.Fatal("leaked work")
	}
}

func TestConfigAtomicMergeAndFailure(t *testing.T) {
	state, dir := t.TempDir(), t.TempDir()
	e, err := Open(state, dir)
	if err != nil {
		t.Fatal(err)
	}
	rate := ipc.UInt(123)
	proxy := "socks5://example.test"
	var wg sync.WaitGroup
	for _, patch := range []ipc.EngineConfigPatch{{MaxBytesPerSec: &rate}, {ProxyURL: &proxy}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := e.SetConfig(patch); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	want := ipc.EngineConfig{ProxyURL: proxy, ConcurrencyPreset: ipc.Balanced, MaxBytesPerSec: rate}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	e, err = Open(state, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if e.Config() != want {
		t.Fatal(e.Config())
	}
	path := filepath.Join(state, "config.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	newRate := ipc.UInt(456)
	if _, err := e.SetConfig(ipc.EngineConfigPatch{MaxBytesPerSec: &newRate}); err == nil || e.Config() != want {
		t.Fatal("failed config persisted in memory", err)
	}
}

func TestMirrorProbeAndSkipSizeMismatch(t *testing.T) {
	e := testEngine(t)
	spec := ipc.Spec{JobID: testID, FileName: "out", ConflictPolicy: ipc.Skip}
	path := filepath.Join(e.output, spec.FileName)
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	e.client.Transport = testTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "primary.test" {
			return &http.Response{StatusCode: 404, Body: http.NoBody}, nil
		}
		if r.URL.Host != "mirror.test" {
			t.Errorf("unexpected URL %s", r.URL)
		}
		return &http.Response{StatusCode: 200, ContentLength: 3, Body: io.NopCloser(strings.NewReader("new"))}, nil
	})
	j, code := e.submit(spec, ipc.Source{URL: "https://primary.test", Mirrors: []string{"https://mirror.test"}})
	if code != "" {
		t.Fatal(code)
	}
	if s := finished(t, j); s.Phase != "completed" || s.SkippedExisting {
		t.Fatal(s)
	}
	for name, want := range map[string]string{"out": "keep", "out (1)": "new"} {
		if data, err := os.ReadFile(filepath.Join(e.output, name)); err != nil || string(data) != want {
			t.Fatal(name, err)
		}
	}
}

func TestLivePriorityDuringProbeAndBulkControls(t *testing.T) {
	e := testEngine(t)
	probing := make(chan struct{}, 2)
	e.client.Transport = testTransport(func(r *http.Request) (*http.Response, error) {
		probing <- struct{}{}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	for _, id := range []string{testID, otherID} {
		_, code := e.submit(ipc.Spec{JobID: id, FileName: "out"}, ipc.Source{URL: "https://primary.test"})
		if code != "" {
			t.Fatal(code)
		}
		receive(t, probing)
	}
	r := rpc(t, e, ipc.Request{Op: "set_priority", JobID: testID, Priority: ipc.High})
	if r.Snapshot == nil || r.Snapshot.Priority != ipc.High {
		t.Fatal(r)
	}
	for _, want := range []int64{2, 0} {
		r = rpc(t, e, ipc.Request{Op: "pause_all"})
		if r.Affected == nil || *r.Affected != want {
			t.Fatal(r)
		}
	}
	if r = rpc(t, e, ipc.Request{Op: "cancel", JobID: otherID}); !r.OK {
		t.Fatal(r)
	}
	r = rpc(t, e, ipc.Request{Op: "clear_history"})
	if r.Cleared == nil || *r.Cleared != 1 {
		t.Fatal(r)
	}
	records, err := e.store.Load()
	if err != nil || len(records) != 1 || records[0].Priority != ipc.High || records[0].Phase != "paused" {
		t.Fatal(records, err)
	}
}

func TestConfigReconcilesVisibleReplacement(t *testing.T) {
	e := testEngine(t)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Host != "download.invalid" {
			t.Errorf("unexpected proxy target %s", r.URL.Host)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer proxy.Close()
	want := ipc.EngineConfig{ProxyURL: proxy.URL, ConcurrencyPreset: ipc.Aggressive, MaxBytesPerSec: 1000}
	fault := errors.New("directory sync")
	e.saveConfig = func(c ipc.EngineConfig) error {
		// Make readback distinguishable from applying the original patch.
		c.MaxBytesPerSec = want.MaxBytesPerSec
		if err := e.store.SaveConfig(c); err != nil {
			return err
		}
		return errors.Join(checkpoint.ErrReplaced, fault)
	}
	got, err := e.SetConfig(ipc.EngineConfigPatch{ProxyURL: &want.ProxyURL, ConcurrencyPreset: &want.ConcurrencyPreset})
	if !errors.Is(err, fault) || got != want || e.Config() != want || e.slots.limits != policy.Preset(want.ConcurrencyPreset) {
		t.Fatal(got, err, e.Config(), e.slots.limits)
	}
	res, err := e.client.Get("http://download.invalid/file")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatal("proxy not updated", res.StatusCode)
	}
}

func TestHashCapabilities(t *testing.T) {
	e := testEngine(t)
	info := rpc(t, e, ipc.Request{Op: "get_info"}).Info
	for _, name := range []string{"sha256", "md5", "sha1"} {
		h := &ipc.ExpectedHash{Algorithm: ipc.HashAlgorithm(name)}
		if slices.Contains(info.Capabilities, name) != verify.Supports(h) {
			t.Fatal(name, info.Capabilities)
		}
		if !verify.Supports(h) {
			h.Value = strings.Repeat("0", map[string]int{"md5": 32, "sha1": 40}[name])
			if _, code := e.submit(ipc.Spec{JobID: testID, FileName: "a", ExpectedHash: h}, ipc.Source{URL: "https://example.org"}); code != "INVALID" {
				t.Fatal(name, code)
			}
		}
	}
}

func TestSkipVerificationIndependentOfHTTPAndFileCapacity(t *testing.T) {
	e := testEngine(t)
	e.slots.configure(policy.Limits{Global: 1, Job: 1, Origin: 1})
	release := e.slots.acquire(t.Context(), otherID, "https://example.org:443", e.files)
	defer release()
	defer e.slots.releaseFile(e.files, "https://example.org:443")
	r := paused(testID, e.output)
	r.Spec.ConflictPolicy = ipc.Skip
	size := ipc.UInt(3)
	r.Size = int64(size)
	r.Spec.ExpectedBytes = &size
	if err := os.WriteFile(filepath.Join(e.output, r.Spec.FileName), []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	j := newJob(r, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if f := e.run(ctx, j, ipc.Source{URL: "https://example.org/file"}); f != nil || !j.record.SkippedExisting || len(e.slots.localVerify) != 0 {
		t.Fatal("local verification waited for a network slot", f, j.record.Phase)
	}
}

func TestSkipProbeRetryDoesNotRehash(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Spec.ConflictPolicy = ipc.Skip
	digest := testDigest
	r.Spec.ExpectedSHA256 = &digest
	path := filepath.Join(e.output, r.Spec.FileName)
	if err := os.WriteFile(path, []byte("different"), 0600); err != nil {
		t.Fatal(err)
	}
	attempts := 0
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		attempts++
		if attempts == 1 {
			// No further local verification can run. A probe retry still has
			// to finish even while the entire disk pool is busy.
			for range cap(e.slots.localVerify) {
				select {
				case e.slots.localVerify <- struct{}{}:
				default:
					t.Fatal("disk lease held during probe")
				}
			}
			return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
		}
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})
	j := newJob(r, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if f := e.run(ctx, j, ipc.Source{URL: "https://example.org/file"}); f != nil || attempts != 2 || !j.record.Published || j.record.SkippedExisting {
		t.Fatal(f, attempts, j.record.Phase)
	}
	if len(e.files) != 0 || e.slots.active != 0 {
		t.Fatal("HTTP lease leaked")
	}
}

func TestSkipAfterProbeRechecksIdentity(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Spec.ConflictPolicy = ipc.Skip
	path := filepath.Join(e.output, r.Spec.FileName)
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		if err := os.Rename(path, path+".old"); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("now"), 0600); err != nil {
			t.Fatal(err)
		}
		return &http.Response{StatusCode: 200, ContentLength: 3, Body: io.NopCloser(strings.NewReader("new"))}, nil
	})
	j := newJob(r, 1)
	if f := e.run(t.Context(), j, ipc.Source{URL: "https://example.org/file"}); f != nil || j.record.SkippedExisting || !j.record.Published {
		t.Fatal(f, j.record.Phase)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "now" {
		t.Fatal(string(data), err)
	}
}

func TestBusyLocalVerificationDoesNotBlockMissingDestination(t *testing.T) {
	e := testEngine(t)
	for range cap(e.slots.localVerify) {
		e.slots.localVerify <- struct{}{}
	}
	r := paused(testID, e.output)
	r.Spec.ConflictPolicy = ipc.Skip
	size := ipc.UInt(1)
	r.Spec.ExpectedBytes = &size
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, ContentLength: 1, Body: io.NopCloser(strings.NewReader("x"))}, nil
	})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	j := newJob(r, 1)
	if f := e.run(ctx, j, ipc.Source{URL: "https://example.org/file"}); f != nil || !j.record.Published || j.record.SkippedExisting {
		t.Fatal("download waited for a local reader", f, j.record.Phase)
	}
}
