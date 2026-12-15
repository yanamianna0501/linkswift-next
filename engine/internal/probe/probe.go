// Package probe negotiates a transfer mode with a single range GET.
package probe

import (
	"context"
	"io"
	"net/http"
	"strings"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
)

type Result struct {
	FinalURL string
	// Body transfers ownership of a successful full response to the caller.
	Body         io.ReadCloser
	Mode         string
	Size         int64 // -1 if the response and spec both omit a length.
	ETag         string
	LastModified string
}

func Get(ctx context.Context, client *http.Client, source ipc.Source, expected *ipc.UInt) (Result, *fetch.Failure) {
	result, failure := get(ctx, client, source, expected)
	// A missing resource or unusable probe describes this endpoint only.
	// Never bypass authorization, TLS, or redirect policy failures.
	if failure != nil && len(source.Mirrors) > 0 && (failure.Code == "RANGE_INVALID" || failure.Code == "IO") {
		failure.Retry = true
	}
	return result, failure
}

func get(ctx context.Context, client *http.Client, source ipc.Source, expected *ipc.UInt) (Result, *fetch.Failure) {
	req, err := policy.Request(ctx, source)
	if err != nil {
		return Result{}, fetch.RequestError(err)
	}
	req.Header.Set("Range", "bytes=0-0")
	res, err := client.Do(req)
	if err != nil {
		return Result{}, fetch.RequestError(err)
	}
	handedOff := false
	defer func() {
		if !handedOff {
			res.Body.Close()
		}
	}()

	result := Result{Mode: "stream", Size: -1, FinalURL: fetch.ResponseURL(res, req)}
	if dates := res.Header.Values("Last-Modified"); len(dates) > 1 {
		return Result{}, fetch.Fault("RANGE_INVALID")
	} else if len(dates) == 1 {
		result.LastModified = dates[0]
	}
	switch res.StatusCode {
	case http.StatusPartialContent:
		ranges := res.Header.Values("Content-Range")
		if !fetch.Identity(res) || len(ranges) != 1 || !strings.HasPrefix(ranges[0], "bytes 0-0/") ||
			(res.ContentLength >= 0 && res.ContentLength != 1) {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		total := strings.TrimPrefix(ranges[0], "bytes 0-0/")
		if total != "*" {
			size, err := ipc.ParseUInt(total)
			if err != nil || size == 0 {
				return Result{}, fetch.Fault("RANGE_INVALID")
			}
			result.Size = int64(size)
		} else if expected != nil && *expected == 0 {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		body, err := io.ReadAll(io.LimitReader(res.Body, 2))
		if err != nil {
			return Result{}, fetch.RequestError(err)
		}
		if len(body) != 1 {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		tags := res.Header.Values("ETag")
		if result.Size > 0 && len(tags) == 1 && fetch.EntityTag(tags[0]) {
			result.Mode, result.ETag = "range", tags[0]
		}
	case http.StatusRequestedRangeNotSatisfiable:
		ranges := res.Header.Values("Content-Range")
		if len(ranges) != 1 || ranges[0] != "bytes */0" {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		result.Mode, result.Size = "range", 0
	case http.StatusOK:
		if !fetch.Identity(res) {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		result.Size = res.ContentLength
	default:
		return Result{}, fetch.Status(res)
	}

	if expected != nil {
		if result.Size >= 0 && result.Size != int64(*expected) {
			return Result{}, fetch.Fault("RANGE_INVALID")
		}
		result.Size = int64(*expected)
	}
	if res.StatusCode == http.StatusOK {
		result.Body = res.Body
		handedOff = true
	}
	return result, nil
}
