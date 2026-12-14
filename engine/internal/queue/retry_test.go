package queue

import (
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/url"
	"syscall"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
)

func TestPermanentRequestErrorsSkipRetries(t *testing.T) {
	for _, tc := range []struct {
		name    string
		err     error
		code    string
		retries int
	}{
		{"header", nil, "INVALID", 0},
		{"url", &url.Error{Op: "parse", URL: "secret", Err: url.EscapeError("%")}, "INVALID", 0},
		{"hostname", x509.HostnameError{Host: "secret"}, "DENIED", 0},
		{"wrapped hostname", &x509.HostnameError{Host: "secret"}, "DENIED", 0},
		{"untrusted", x509.UnknownAuthorityError{}, "DENIED", 0},
		{"expired", x509.CertificateInvalidError{Reason: x509.Expired}, "DENIED", 0},
		{"TLS", &tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}, "DENIED", 0},
		{"connection reset", syscall.ECONNRESET, "", 1},
		{"server", nil, "", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := testEngine(t)
			source := ipc.Source{URL: "https://example.org/file?token=secret"}
			if tc.name == "header" {
				source.Headers = []ipc.Header{{"authorization", "secret\v"}}
			}
			attempts := 0
			e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
				if attempts == 1 {
					if tc.err != nil {
						return nil, tc.err
					}
					return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
				}
				return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
			})
			f := e.retry(t.Context(), testID, "example.org", func() *fetch.Failure {
				attempts++
				_, failure := probe.Get(t.Context(), e.client, source, nil)
				return failure
			})
			if attempts-1 != tc.retries || (f == nil) != (tc.code == "") || f != nil && (f.Retry || f.Error() != tc.code) {
				t.Fatal("unexpected retry or diagnostic", attempts, f)
			}
		})
	}
}
