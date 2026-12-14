// Package policy scopes download credentials to the original request's origin.
package policy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

const PerOrigin = 8

var ErrDenied = errors.New("download destination denied")

func Parse(raw string) (*url.URL, error) {
	if strings.ContainsAny(raw, "\\ \t\r\n\x00") || strings.IndexFunc(raw, func(r rune) bool {
		return r < 0x20 || r == 0x7f
	}) >= 0 {
		return nil, ErrDenied
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, ErrDenied
	}
	if _, err := Origin(u); err != nil {
		return nil, err
	}
	return u, nil
}

func Origin(u *url.URL) (string, error) {
	if u == nil || u.User != nil || u.Opaque != "" || u.Hostname() == "" ||
		(u.Scheme != "http" && u.Scheme != "https") {
		return "", ErrDenied
	}
	host := strings.ToLower(u.Hostname())
	if strings.ContainsAny(host, "%/\\@?# \t\r\n\x00") {
		return "", ErrDenied
	}
	if ip, err := netip.ParseAddr(host); err == nil && ip.Zone() == "" {
		if strings.HasPrefix(u.Host, "[") && !ip.Is6() {
			return "", ErrDenied
		}
		host = ip.String()
	} else if strings.ContainsAny(host, ":[]<>^|") || strings.HasPrefix(u.Host, "[") {
		return "", ErrDenied
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil || number == 0 {
		return "", ErrDenied
	}
	return u.Scheme + "://" + net.JoinHostPort(host, strconv.FormatUint(number, 10)), nil
}

func Request(ctx context.Context, source ipc.Source) (*http.Request, error) {
	u, err := Parse(source.URL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, ErrDenied
	}
	req.Header.Set("Accept-Encoding", "identity")
	for _, header := range source.Headers {
		if !ipc.ValidHeader(header) {
			return nil, ipc.ErrInvalidEnvelope
		}
		req.Header.Set(header[0], header[1])
	}
	cookies, ok := source.CookieHeader()
	if !ok {
		return nil, ipc.ErrInvalidEnvelope
	}
	if cookies != "" {
		req.Header.Set("Cookie", cookies)
	}
	return req, nil
}

func redirect(req *http.Request, via []*http.Request) error {
	if len(via) > 5 {
		return ErrDenied
	}
	next, err := Origin(req.URL)
	if err != nil {
		return err
	}
	previous := via[len(via)-1]
	last, err := Origin(previous.URL)
	if err != nil {
		return err
	}
	// Go rebuilds headers from the initial request on each hop and may add
	// an automatic Referer. Only copy the credentials from the previous hop.
	for _, name := range []string{"Cookie", "Authorization", "Referer"} {
		req.Header.Del(name)
		if next == last {
			for _, value := range previous.Header.Values(name) {
				req.Header.Add(name, value)
			}
		}
	}
	return nil
}

// Client applies a second origin limit to the actual HTTP requests, including
// redirected traffic from otherwise unrelated scheduler origins.
func Client() *http.Client { return ClientWithIdleTimeout(30 * time.Second) }

// ClientWithIdleTimeout bounds a stalled body independently of transfer duration.
func ClientWithIdleTimeout(idle time.Duration) *http.Client {
	if idle <= 0 {
		idle = 30 * time.Second
	}
	base := &http.Transport{
		DialContext:           (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		DisableCompression:    true,
		MaxIdleConns:          32,
		MaxIdleConnsPerHost:   PerOrigin,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	return &http.Client{Transport: &originTransport{base: base, idle: idle, gates: make(map[string]*gate)}, CheckRedirect: redirect}
}

type gate struct {
	slots chan struct{}
	users int
}

type originTransport struct {
	base  *http.Transport
	idle  time.Duration
	mu    sync.Mutex
	gates map[string]*gate
}

func (t *originTransport) CloseIdleConnections() { t.base.CloseIdleConnections() }

func (t *originTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	origin, err := Origin(req.URL)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	g := t.gates[origin]
	if g == nil {
		g = &gate{slots: make(chan struct{}, PerOrigin)}
		t.gates[origin] = g
	}
	g.users++
	t.mu.Unlock()

	forget := func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		g.users--
		if g.users == 0 {
			delete(t.gates, origin)
		}
	}
	select {
	case g.slots <- struct{}{}:
	case <-req.Context().Done():
		forget()
		return nil, req.Context().Err()
	}
	release := func() {
		<-g.slots
		forget()
	}
	ctx, cancel := context.WithCancel(req.Context())
	res, err := t.base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		cancel()
		release()
		return nil, err
	}
	body := &heldBody{ReadCloser: res.Body, idle: t.idle, release: release, cancel: cancel}

	res.Body = body
	return res, nil
}

type heldBody struct {
	io.ReadCloser
	once       sync.Once
	release    func()
	cancel     context.CancelFunc
	generation uint64
	idle       time.Duration
	mu         sync.Mutex
	closed     bool
	err        error
}

func (b *heldBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	b.generation++
	generation := b.generation
	timer := time.AfterFunc(b.idle, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if !b.closed && generation == b.generation {
			b.cancel()
		}
	})
	b.mu.Unlock()
	n, err := b.ReadCloser.Read(p)
	b.mu.Lock()
	b.generation++
	timer.Stop()
	b.mu.Unlock()
	return n, err
}

func (b *heldBody) Close() error {
	b.once.Do(func() {
		b.mu.Lock()
		b.closed = true
		b.mu.Unlock()
		b.cancel()
		b.err = b.ReadCloser.Close()
		b.release()
	})
	return b.err
}
