// Package fetch executes one bounded download attempt.
package fetch

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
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
	Canceled    bool
}

func (f *Failure) Error() string { return f.Code }

func Fault(code string) *Failure { return &Failure{Code: code} }

func transient() *Failure { return &Failure{Code: "RETRY_EXHAUSTED", Retry: true} }

func RequestError(err error) *Failure {
	// Neither the URL (possibly signed) nor the certificate error belongs in IPC.
	var verification *tls.CertificateVerificationError
	if errors.Is(err, policy.ErrDenied) || errors.As(err, &verification) ||
		certificateError[x509.UnknownAuthorityError](err) || certificateError[x509.CertificateInvalidError](err) ||
		certificateError[x509.HostnameError](err) || certificateError[x509.SystemRootsError](err) ||
		certificateError[x509.InsecureAlgorithmError](err) || certificateError[x509.ConstraintViolationError](err) {
		return Fault("DENIED")
	}
	var request *url.Error
	var escape url.EscapeError
	var host url.InvalidHostError
	if errors.Is(err, ipc.ErrInvalidEnvelope) || errors.As(err, &escape) || errors.As(err, &host) ||
		errors.As(err, &request) && request.Op == "parse" {
		return Fault("INVALID")
	}
	f := transient()
	f.Canceled = errors.Is(err, context.Canceled)
	return f
}

// TLS normally wraps value errors. A custom transport may wrap pointers.
func certificateError[T error, P interface {
	*T
	error
}](err error) bool {
	return errors.As(err, new(T)) || errors.As(err, new(P))
}

func Status(res *http.Response) *Failure {
	switch code := res.StatusCode; {
	case code == 401 || code == 403:
		return Fault("AUTH_EXPIRED")
	case code == 408 || code == 429 || code >= 500 && code < 600:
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
	return RangeProgress(ctx, client, source, file, start, end, size, Validators{ETag: etag}, nil)
}

type Validators struct{ ETag, LastModified, FinalURL string }

func ResponseURL(res *http.Response, req *http.Request) string {
	if res.Request != nil && res.Request.URL != nil {
		return res.Request.URL.String()
	}
	return req.URL.String()
}

// RangeProgress reports only bytes successfully written at their final offsets.
// The coordinator defers committing the last unit until EOF validates the range.
func RangeProgress(ctx context.Context, client *http.Client, source ipc.Source, file *os.File,
	start, end, size int64, validators Validators, progress func(int64)) (time.Duration, *Failure) {
	req, err := policy.Request(ctx, source)
	if err != nil {
		return 0, RequestError(err)
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
	req.Header.Set("If-Range", validators.ETag)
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
	tags, dates := res.Header.Values("ETag"), res.Header.Values("Last-Modified")
	if len(tags) > 1 || len(tags) == 1 && tags[0] != validators.ETag ||
		len(dates) > 1 || validators.LastModified != "" && len(dates) > 0 && dates[0] != validators.LastModified ||
		validators.FinalURL != "" && ResponseURL(res, req) != validators.FinalURL {
		return latency, Fault("SOURCE_CHANGED")
	}
	ranges := res.Header.Values("Content-Range")
	if !Identity(res) || len(ranges) != 1 {
		return latency, Fault("RANGE_INVALID")
	}
	_, rawTotal, ok := strings.Cut(ranges[0], "/")
	total, err := ipc.ParseUInt(rawTotal)
	if !ok || err != nil || int64(total) <= start {
		return latency, Fault("RANGE_INVALID")
	}
	// A smaller representation may legally shorten the requested suffix.
	last := min(end, int64(total)-1)
	if ranges[0] != ContentRange(start, last, int64(total)) || res.ContentLength >= 0 && res.ContentLength != last-start+1 {
		return latency, Fault("RANGE_INVALID")
	}
	if int64(total) != size {
		return latency, Fault("SOURCE_CHANGED")
	}
	length := end - start + 1
	// A 206 in response to If-Range can omit validators (RFC 9110).
	_, failure := copyAt(ctx, file, res.Body, start, length, progress)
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

// StreamBody consumes a validated full probe response. Its owner closes it.
func StreamBody(ctx context.Context, file *os.File, body io.Reader, size int64, progress func(int64)) (int64, *Failure) {
	return copyAt(ctx, file, body, 0, size, progress)
}

const writeSize = 256 << 10

// Fixed-size arrays keep an unusually large response from growing the pool.
var transferBuffers = sync.Pool{New: func() any { return new([writeSize]byte) }}

func copyAt(ctx context.Context, file io.WriterAt, body io.Reader, start, size int64,
	progress func(int64)) (int64, *Failure) {
	buf := transferBuffers.Get().(*[writeSize]byte)
	defer transferBuffers.Put(buf)
	var copied int64
	used := 0
	for {
		// Fill the same aligned write buffer across arbitrarily short reads.
		limit := writeSize - int((start+copied)%writeSize)
		err := ctx.Err()
		if err == nil {
			var n int
			n, err = body.Read(buf[used:limit])
			used += n
			if (size >= 0 && int64(used) > size-copied) || int64(used) > 1<<63-1-start-copied {
				return copied, Fault("RANGE_INVALID")
			}
		}
		if used != 0 && (used == limit || err != nil) {
			n, writeErr := file.WriteAt(buf[:used], start+copied)
			if writeErr != nil || n != used {
				return copied, Fault("IO")
			}
			copied += int64(used)
			used = 0
			if progress != nil {
				progress(copied)
			}
		}
		switch {
		case err == io.EOF && (size < 0 || size == copied):
			return copied, nil
		case err != nil:
			f := transient()
			f.Canceled = errors.Is(err, context.Canceled)
			return copied, f
		}
	}
}
