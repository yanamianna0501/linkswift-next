package probe

import (
	"context"
	"net/http"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

func TestGet(t *testing.T) {
	expected := ipc.UInt(3)
	for _, tc := range []struct {
		name                     string
		status                   int
		contentRange, etag, body string
		expected                 *ipc.UInt
		want                     Result
		code                     string
	}{
		{name: "empty", status: 416, contentRange: "bytes */0", want: Result{Mode: "range", Size: 0}},
		{name: "strong", status: 206, contentRange: "bytes 0-0/3", etag: `"identity"`, body: "a", expected: &expected, want: Result{Mode: "range", Size: 3, ETag: `"identity"`}},
		{name: "unknown", status: 206, contentRange: "bytes 0-0/*", etag: `"identity"`, body: "a", want: Result{Mode: "stream", Size: -1}},
		{name: "unknown with spec", status: 206, contentRange: "bytes 0-0/*", etag: `"identity"`, body: "a", expected: &expected, want: Result{Mode: "stream", Size: 3}},
		{name: "unknown invalid body", status: 206, contentRange: "bytes 0-0/*", body: "aa", code: "RANGE_INVALID"},
		{name: "weak", status: 206, contentRange: "bytes 0-0/3", etag: `W/"identity"`, body: "a", want: Result{Mode: "stream", Size: 3}},
		{name: "ignored", status: 200, body: "abc", want: Result{Mode: "stream", Size: 3}},
		{name: "malformed", status: 206, contentRange: "bytes 0-0/03", body: "a", code: "RANGE_INVALID"},
		{name: "probe body too large", status: 206, contentRange: "bytes 0-0/3", body: "ab", code: "RANGE_INVALID"},
		{name: "probe body too short", status: 206, contentRange: "bytes 0-0/3", code: "RANGE_INVALID"},
		{name: "size mismatch", status: 206, contentRange: "bytes 0-0/4", body: "a", expected: &expected, code: "RANGE_INVALID"},
		{name: "expired", status: 401, code: "AUTH_EXPIRED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var network testnet.Network
			url := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.Header.Get("Range") != "bytes=0-0" || r.Header.Get("Accept-Encoding") != "identity" {
					t.Error("incorrect probe request")
				}
				if tc.contentRange != "" {
					w.Header().Set("Content-Range", tc.contentRange)
				}
				if tc.etag != "" {
					w.Header().Set("ETag", tc.etag)
				}
				w.WriteHeader(tc.status)
				w.Write([]byte(tc.body))
			}))
			client := network.Client()
			defer client.CloseIdleConnections()
			got, failure := Get(context.Background(), client, ipc.Source{URL: url}, tc.expected)
			if got.Body != nil {
				defer got.Body.Close()
			}
			if tc.code == "" {
				if got.FinalURL != url || (got.Body != nil) != (tc.status == 200) {
					t.Fatal("unexpected response ownership", got)
				}
				got.Body = nil
				got.FinalURL = ""
			}
			if tc.code != "" {
				if failure == nil || failure.Code != tc.code {
					t.Fatalf("failure = %v, want %s", failure, tc.code)
				}
			} else if failure != nil || got != tc.want {
				t.Fatalf("result = %+v, failure = %v, want %+v", got, failure, tc.want)
			}
		})
	}
}
