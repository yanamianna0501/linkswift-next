// Package fetch executes one bounded download attempt.
package fetch

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
)

const (
	ChunkSize     int64 = 4 << 20
	BufferSize          = 64 << 10
	Attempts            = 5
	MaxRetryAfter       = 2 * time.Minute
)

type Failure struct {
	Code        string
	Retry       bool
	After       time.Duration
	RateLimited bool
}

func (f *Failure) Error() string { return f.Code }

func Fault(code string) *Failure { return &Failure{Code: code} }

func transient() *Failure { return &Failure{Code: "RETRY_EXHAUSTED", Retry: true} }

func RequestError(err error) *Failure {
	if errors.Is(err, policy.ErrDenied) {
		return Fault("DENIED")
	}
	return transient()
}

func Status(res *http.Response) *Failure {
	switch res.StatusCode {
	case 401, 403:
		return Fault("AUTH_EXPIRED")
	case 408, 429, 500, 502, 503, 504:
		return &Failure{Code: "RETRY_EXHAUSTED", Retry: true, After: retryAfter(res.Header.Get("Retry-After")),
			RateLimited: res.StatusCode == http.StatusTooManyRequests}
	default:
		return Fault("IO")
	}
}

func retryAfter(header string) time.Duration {
	s := strings.TrimSpace(header)
	if seconds, err := strconv.ParseUint(s, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		if seconds > uint64(MaxRetryAfter/time.Second) {
			return MaxRetryAfter
		}
		return time.Duration(seconds) * time.Second
	}
	if date, err := http.ParseTime(s); err == nil {
		return min(MaxRetryAfter, max(0, time.Until(date)))
	}
	return 0
}

func Backoff(attempt int, after time.Duration) time.Duration {
	delay := min(8*time.Second, 250*time.Millisecond<<min(attempt-1, 5))
	return max(min(after, MaxRetryAfter), min(8*time.Second, delay+time.Duration(rand.Int64N(int64(delay/2)))))
}

func Count(size int64) int64 {
	if size <= 0 {
		return 0
	}
	return (size-1)/ChunkSize + 1
}

func Bounds(index, size int64) (start, end int64) {
	start = index * ChunkSize
	return start, start + min(ChunkSize, size-start) - 1
}

func EntityTag(value string) bool {
	if len(value) < 2 || value[0] != '"' || value[len(value)-1] != '"' {
		return false
	}
	for i := 1; i < len(value)-1; i++ {
		if ch := value[i]; ch <= ' ' || ch == '"' || ch == 0x7f {
			return false
		}
	}
	return true
}

func ContentRange(start, end, size int64) string {
	return fmt.Sprintf("bytes %d-%d/%d", start, end, size)
}

func Identity(res *http.Response) bool {
	values := res.Header.Values("Content-Encoding")
	return len(values) == 0 || len(values) == 1 && strings.EqualFold(values[0], "identity")
}

// Range reports time to response headers separately from body throughput.
func Range(ctx context.Context, client *http.Client, source ipc.Source, file *os.File,
	start, end, size int64, etag string) (time.Duration, *Failure) {
	req, err := policy.Request(ctx, source)
	if err != nil {
		return 0, RequestError(err)
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
	req.Header.Set("If-Range", etag)
	began := time.Now()
	res, err := client.Do(req)
	latency := time.Since(began)
	if err != nil {
		return latency, RequestError(err)
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK, http.StatusPreconditionFailed, http.StatusRequestedRangeNotSatisfiable:
		return latency, Fault("SOURCE_CHANGED")
	case http.StatusPartialContent:
	default:
		return latency, Status(res)
	}
	tags := res.Header.Values("ETag")
	if len(tags) > 0 && (len(tags) != 1 || tags[0] != etag) {
		return latency, Fault("SOURCE_CHANGED")
	}
	ranges := res.Header.Values("Content-Range")
	length := end - start + 1
	if !Identity(res) || len(ranges) != 1 || ranges[0] != ContentRange(start, end, size) ||
		(res.ContentLength >= 0 && res.ContentLength != length) {
		return latency, Fault("RANGE_INVALID")
	}
	_, failure := copyAt(ctx, file, res.Body, start, length, nil)
	return latency, failure
}

func Stream(ctx context.Context, client *http.Client, source ipc.Source, file *os.File, size int64,
	progress func(int64)) (int64, *Failure) {
	if err := file.Truncate(0); err != nil {
		return 0, Fault("IO")
	}
	req, err := policy.Request(ctx, source)
	if err != nil {
		return 0, RequestError(err)
	}
	res, err := client.Do(req)
	if err != nil {
		return 0, RequestError(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		if res.StatusCode == http.StatusPartialContent {
			return 0, Fault("RANGE_INVALID")
		}
		return 0, Status(res)
	}
	if !Identity(res) || (size >= 0 && res.ContentLength >= 0 && res.ContentLength != size) {
		return 0, Fault("RANGE_INVALID")
	}
	if size < 0 {
		size = res.ContentLength
	}
	return copyAt(ctx, file, res.Body, 0, size, progress)
}

func copyAt(ctx context.Context, file *os.File, body io.Reader, start, size int64,
	progress func(int64)) (int64, *Failure) {
	buf := make([]byte, BufferSize)
	var copied int64
	for {
		if ctx.Err() != nil {
			return copied, transient()
		}
		n, err := body.Read(buf)
		if n > 0 {
			if (size >= 0 && int64(n) > size-copied) || int64(n) > 1<<63-1-start-copied {
				return copied, Fault("RANGE_INVALID")
			}
			if _, writeErr := file.WriteAt(buf[:n], start+copied); writeErr != nil {
				return copied, Fault("IO")
			}
			copied += int64(n)
			if progress != nil {
				progress(copied)
			}
		}
		switch {
		case err == io.EOF && (size < 0 || size == copied):
			return copied, nil
		case err != nil:
			return copied, transient()
		}
	}
}
