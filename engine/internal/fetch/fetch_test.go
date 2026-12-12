package fetch

import (
	"context"
	"io"
	"math"
	"net/http"
	"os"
	"strings"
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
