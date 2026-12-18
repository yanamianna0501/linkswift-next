package fetch

import (
	"context"
	"io"
	"math"
	"net/http"
	"os"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

func TestChunkBounds(t *testing.T) {
	for _, tc := range []struct{ size, count, start, end int64 }{
		{0, 0, 0, 0},
		{1, 1, 0, 0},
		{ChunkSize - 1, 1, 0, ChunkSize - 2},
		{ChunkSize, 1, 0, ChunkSize - 1},
		{ChunkSize + 1, 2, ChunkSize, ChunkSize},
		{2 * ChunkSize, 2, ChunkSize, 2*ChunkSize - 1},
		{math.MaxInt64, (math.MaxInt64-1)/ChunkSize + 1, math.MaxInt64 / ChunkSize * ChunkSize, math.MaxInt64 - 1},
	} {
		if count := Count(tc.size); count != tc.count {
			t.Fatalf("Count(%d) = %d, want %d", tc.size, count, tc.count)
		}
		if tc.count != 0 {
			start, end := Bounds(tc.count-1, tc.size)
			if start != tc.start || end != tc.end {
				t.Errorf("last chunk for %d is %d-%d, want %d-%d", tc.size, start, end, tc.start, tc.end)
			}
		}
	}
}

func TestBackoff(t *testing.T) {
	for attempt := 1; attempt <= Attempts; attempt++ {
		base := 250 * time.Millisecond << (attempt - 1)
		delay := Backoff(attempt, 0)
		if delay < base || delay >= base+base/2 {
			t.Errorf("attempt %d delay %s outside jitter window", attempt, delay)
		}
	}
	if delay := Backoff(12, 0); delay != 8*time.Second {
		t.Errorf("capped exponential backoff = %s", delay)
	}
	if delay := Backoff(1, retryAfter("10")); delay != 10*time.Second {
		t.Errorf("Retry-After override = %s", delay)
	}
	if delay := retryAfter(time.Now().Add(time.Minute).UTC().Format(http.TimeFormat)); delay < 58*time.Second {
		t.Errorf("HTTP-date Retry-After = %s", delay)
	}
}

func TestRetryAfterLimit(t *testing.T) {
	for _, v := range []string{"18446744073709551615", "9999999999999999999999999999", "Fri, 31 Dec 9999 23:59:59 GMT"} {
		if d := retryAfter(v); d != MaxRetryAfter {
			t.Errorf("%q: %v", v, d)
		}
	}
	if retryAfter("-5") != 0 || retryAfter("bad") != 0 || Backoff(1, time.Duration(math.MaxInt64)) != MaxRetryAfter {
		t.Fatal("invalid backoff")
	}
}

func TestRangeAndStream(t *testing.T) {
	for _, tc := range []struct {
		name            string
		stream          bool
		status          int
		body, tag, code string
	}{
		{"range", false, 206, "abc", `"tag"`, ""},
		{"range short", false, 206, "ab", "", "RETRY_EXHAUSTED"},
		{"range long", false, 206, "abcd", "", "RANGE_INVALID"},
		{"changed", false, 206, "abc", `"other"`, "SOURCE_CHANGED"},
		{"ignored", false, 200, "abc", "", "SOURCE_CHANGED"},
		{"stream", true, 200, "abc", "", ""},
		{"stream short", true, 200, "ab", "", "RETRY_EXHAUSTED"},
		{"stream long", true, 200, "abcd", "", "RANGE_INVALID"},
		{"partial stream", true, 206, "abc", "", "RANGE_INVALID"},
		{"expired", true, 403, "", "", "AUTH_EXPIRED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var network testnet.Network
			url := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !tc.stream {
					if r.Header.Get("Range") != "bytes=2-4" || r.Header.Get("If-Range") != `"tag"` {
						t.Error("invalid range headers")
					}
					w.Header().Set("Content-Range", "bytes 2-4/5")
					if tc.tag != "" {
						w.Header().Set("ETag", tc.tag)
					}
				}
				w.WriteHeader(tc.status)
				w.(http.Flusher).Flush()
				io.WriteString(w, tc.body)
			}))
			client := network.Client()
			defer client.CloseIdleConnections()
			f, err := os.CreateTemp(t.TempDir(), "part")
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if _, err := f.WriteString("12"); err != nil {
				t.Fatal(err)
			}
			var failure *Failure
			var progress int64
			want := "12abc"
			if tc.stream {
				want = "abc"
				_, failure = Stream(t.Context(), client, ipc.Source{URL: url}, f, 3, func(n int64) { progress = n })
			} else {
				_, failure = Range(t.Context(), client, ipc.Source{URL: url}, f, 2, 4, 5, `"tag"`)
			}
			if tc.code != "" {
				if failure == nil || failure.Code != tc.code {
					t.Fatalf("got %v, want %s", failure, tc.code)
				}
				return
			}
			if failure != nil {
				t.Fatal(failure)
			}
			data, err := os.ReadFile(f.Name())
			if err != nil || string(data) != want || tc.stream && progress != 3 {
				t.Fatal(string(data), progress, err)
			}
		})
	}
}

func TestCopyCancellationAndWriteFailure(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "part")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if n, failure := copyAt(ctx, f, strings.NewReader("a"), 0, -1, nil); n != 0 || failure == nil || !failure.Retry {
		t.Fatal(n, failure)
	}
	f.Close()
	if n, failure := copyAt(t.Context(), f, strings.NewReader("a"), 0, -1, nil); n != 0 || failure == nil || failure.Code != "IO" {
		t.Fatal(n, failure)
	}
}

type writeLog struct {
	data  []byte
	sizes []int
}

func (w *writeLog) WriteAt(p []byte, off int64) (int, error) {
	if int64(len(w.data)) != off {
		return 0, io.ErrShortWrite
	}
	w.data = append(w.data, p...)
	w.sizes = append(w.sizes, len(p))
	return len(p), nil
}

type smallReads struct{ io.Reader }

func (s smallReads) Read(p []byte) (int, error) { return s.Reader.Read(p[:min(len(p), 123)]) }

func TestAggregateWritesAndFlushCancellation(t *testing.T) {
	data := strings.Repeat("abcd", writeSize*2/4+13)
	for range 2 {
		w := new(writeLog)
		n, failure := copyAt(t.Context(), w, smallReads{strings.NewReader(data)}, 0, int64(len(data)), nil)
		if failure != nil || n != int64(len(data)) || string(w.data) != data || len(w.sizes) != 3 ||
			w.sizes[0] != writeSize || w.sizes[1] != writeSize || w.sizes[2] != 52 {
			t.Fatal(n, failure, w.sizes)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	w := new(writeLog)
	n, failure := copyAt(ctx, w, cancelReader{cancel}, 0, -1, nil)
	if failure == nil || n != 3 || string(w.data) != "abc" {
		t.Fatal(n, failure, w.data)
	}
}

type cancelReader struct{ cancel context.CancelFunc }

func (r cancelReader) Read(p []byte) (int, error) { r.cancel(); return copy(p, "abc"), nil }

func TestRangeValidatorContradictions(t *testing.T) {
	for _, tc := range []struct{ change, code string }{
		{"redirect", "SOURCE_CHANGED"}, {"date", "SOURCE_CHANGED"}, {"larger", "SOURCE_CHANGED"},
		{"shorter", "SOURCE_CHANGED"}, {"malformed", "RANGE_INVALID"},
	} {
		t.Run(tc.change, func(t *testing.T) {
			var network testnet.Network
			url := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.change == "redirect" && r.URL.Path != "/other" {
					http.Redirect(w, r, "/other", http.StatusFound)
					return
				}
				content, body, date := "bytes 0-2/3", "abc", "old"
				switch tc.change {
				case "larger":
					content = "bytes 0-2/4"
				case "shorter":
					content, body = "bytes 0-1/2", "ab"
				case "malformed":
					content = "bytes 1-2/4"
				case "date":
					date = "new"
				}
				w.Header().Set("Content-Range", content)
				w.Header().Set("Last-Modified", date)
				w.Header().Set("ETag", `"a"`)
				w.WriteHeader(206)
				io.WriteString(w, body)
			}))
			client := network.Client()
			defer client.CloseIdleConnections()
			file, err := os.CreateTemp(t.TempDir(), "part")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			_, failure := RangeProgress(t.Context(), client, ipc.Source{URL: url}, file, 0, 2, 3, Validators{ETag: `"a"`, FinalURL: url, LastModified: "old"}, nil)
			if failure == nil || failure.Code != tc.code {
				t.Fatal(failure)
			}
		})
	}
}

type failedWriter struct{ err error }

func (f failedWriter) WriteAt([]byte, int64) (int, error) { return 0, f.err }

func TestLocalWriteErrorsNeverRotate(t *testing.T) {
	for _, tc := range []struct {
		cause error
		code  string
	}{
		{syscall.ENOSPC, "DISK_FULL"}, {syscall.EIO, "IO"}, {nil, "IO"},
	} {
		var err error
		if tc.cause != nil {
			err = &os.PathError{Op: "write", Path: "part", Err: tc.cause}
		}
		n, f := copyAt(t.Context(), failedWriter{err}, strings.NewReader("abc"), 0, 3, nil)
		if n != 0 || f == nil || f.Code != tc.code || f.CanFailover() || f.Retry {
			t.Fatal(n, f)
		}
	}
	if runtime.GOOS == "windows" {
		for _, code := range []syscall.Errno{39, 112, 0xc000007f} {
			if f := LocalError(&os.PathError{Err: code}); f.Code != "DISK_FULL" {
				t.Fatal(f)
			}
		}
	}
}

func TestEndpointClassification(t *testing.T) {
	for _, tc := range []struct {
		status        int
		retry, rotate bool
	}{
		{404, false, true}, {416, false, true}, {429, true, true}, {503, true, true},
		{400, false, false}, {401, false, false}, {403, false, false},
	} {
		f := Status(&http.Response{StatusCode: tc.status})
		if f.Retry != tc.retry || f.CanFailover() != tc.rotate {
			t.Fatalf("status %d: %+v", tc.status, *f)
		}
	}
	if !RequestError(syscall.ECONNRESET).CanFailover() || RequestError(context.Canceled).CanFailover() ||
		Fault("RANGE_INVALID").CanFailover() || Fault("IO").CanFailover() {
		t.Fatal("failed to separate endpoint and terminal failures")
	}
}

func TestStatusKeepsOnlyNormalizedRetryOrigin(t *testing.T) {
	req, err := http.NewRequest("GET", "https://CDN.Example.org/file?token=secret", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		status         int
		header, origin string
	}{
		{429, "", "https://cdn.example.org:443"},
		{429, "1", "https://cdn.example.org:443"},
		{503, "1", "https://cdn.example.org:443"},
		{503, "", ""},
	} {
		f := Status(&http.Response{Request: req, StatusCode: tc.status, Header: http.Header{"Retry-After": {tc.header}}})
		if f.EffectiveOrigin != tc.origin || f.RateLimited != (tc.origin != "") || strings.Contains(f.Error(), "secret") {
			t.Fatalf("unexpected status metadata %+v", *f)
		}
	}
}
