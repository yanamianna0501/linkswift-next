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
	// net/http can apply IDNA mappings to Unicode authorities after redirect
	// checks. Accept only the wire ASCII form, before doing any case folding.
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" || strings.HasPrefix(u.Host, "[") != ip.Is6() {
			return "", ErrDenied
		}
		host = ip.String()
	} else {
		if strings.HasPrefix(u.Host, "[") || !ipc.ValidDNSHost(host) {
			return "", ErrDenied
		}
		host = strings.ToLower(host)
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

func (a Access) redirect(req *http.Request, via []*http.Request) error {
	// net/http rebuilds headers from the initial request on every hop and
	// may synthesize Referer. Strip them even on a rejected redirect.
	for name := range req.Header {
		if strings.EqualFold(name, "Cookie") || strings.EqualFold(name, "Authorization") || strings.EqualFold(name, "Referer") {
			delete(req.Header, name)
		}
	}
	if len(via) == 0 || len(via) > 5 {
		return ErrDenied
	}
	next, err := Origin(req.URL)
	if err != nil || !a.allowsHost(req.URL.Hostname()) {
		return ErrDenied
	}
	// A cross-origin hop permanently ends the credential chain.
	for _, prior := range via {
		origin, err := Origin(prior.URL)
		if err != nil {
			return err
		}
		if next != origin {
			return nil
		}
	}
	previous := via[len(via)-1]
	for _, name := range []string{"Cookie", "Authorization", "Referer"} {
		for _, value := range previous.Header.Values(name) {
			req.Header.Add(name, value)
		}
	}
	return nil
}

// Client applies a second origin limit to the actual HTTP requests, including
// redirected traffic from otherwise unrelated scheduler origins.
func Client() *http.Client { return Access{}.Client() }

func (a Access) Client() *http.Client { return a.client(30 * time.Second) }

// ClientWithIdleTimeout bounds a stalled body independently of transfer duration.
func ClientWithIdleTimeout(idle time.Duration) *http.Client { return Access{}.client(idle) }

func (a Access) client(idle time.Duration) *http.Client {
	if idle <= 0 {
		idle = 30 * time.Second
	}
	t := &originTransport{access: a, base: a.newTransport(""), idle: idle, limit: PerOrigin, gates: make(map[string]int), changed: make(chan struct{})}
	return &http.Client{Transport: t, CheckRedirect: a.redirect}
}

func (a Access) newTransport(proxy string) *http.Transport {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	base := &http.Transport{
		DialContext:       dialer.DialContext,
		ForceAttemptHTTP2: true, DisableCompression: true, MaxIdleConns: 32, MaxIdleConnsPerHost: 12,
		IdleConnTimeout: 60 * time.Second, TLSHandshakeTimeout: 15 * time.Second, ResponseHeaderTimeout: 30 * time.Second,
	}
	switch proxy {
	case "":
		base.DialContext = a.directDialer(net.DefaultResolver.LookupNetIP, dialer.DialContext)
	case "system":
		base.Proxy = http.ProxyFromEnvironment
		direct := a.directDialer(net.DefaultResolver.LookupNetIP, dialer.DialContext)
		base.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if ctx.Value(systemProxyKey{}) == true {
				return dialer.DialContext(ctx, network, addr)
			}
			return direct(ctx, network, addr)
		}
	default:
		u, _ := url.Parse(proxy) // validated by Configure
		if u.Scheme == "socks5" {
			port := u.Port()
			if port == "" {
				port = "1080"
			}
			base.DialContext = socksDialer(dialer, net.JoinHostPort(u.Hostname(), port))
		} else {
			base.Proxy = http.ProxyURL(u)
		}
	}
	return base
}

type systemProxyKey struct{}

type originTransport struct {
	access    Access
	base      *http.Transport
	idle      time.Duration
	mu        sync.Mutex
	gates     map[string]int
	changed   chan struct{}
	limit     int
	proxy     string
	bandwidth bucket
}

type Limits struct{ Global, Job, Origin int }

func Preset(p ipc.ConcurrencyPreset) Limits {
	switch p {
	case ipc.Conservative:
		return Limits{8, 2, 4}
	case ipc.Aggressive:
		return Limits{24, 6, 12}
	default:
		return Limits{16, 4, PerOrigin}
	}
}

// Configure retains the origin counters and bandwidth bucket across transport
// swaps. In-flight requests keep their original connections until drained.
func Configure(c *http.Client, config ipc.EngineConfig) error {
	t, ok := c.Transport.(*originTransport)
	if !ok || !config.Valid() {
		return ErrDenied
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.proxy != config.ProxyURL {
		old := t.base
		t.base = t.access.newTransport(config.ProxyURL)
		t.proxy = config.ProxyURL
		old.CloseIdleConnections()
	}
	t.bandwidth.set(int64(config.MaxBytesPerSec))
	t.limit = Preset(config.ConcurrencyPreset).Origin
	t.wake()
	return nil
}

func (t *originTransport) wake() {
	close(t.changed)
	t.changed = make(chan struct{})
}

func (t *originTransport) CloseIdleConnections() {
	t.mu.Lock()
	base := t.base
	t.mu.Unlock()
	base.CloseIdleConnections()
}

func (t *originTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	origin, err := Origin(req.URL)
	// Proxies perform their own DNS resolution. Enforce target authority
	// rules here for all modes, including reused connections and redirects.
	if err != nil || !t.access.allowsHost(req.URL.Hostname()) || (req.Host != "" && req.Host != req.URL.Host) {
		return nil, ErrDenied
	}
	t.mu.Lock()
	for t.gates[origin] >= t.limit {
		changed := t.changed
		t.mu.Unlock()
		select {
		case <-req.Context().Done():
			return nil, req.Context().Err()
		case <-changed:
		}
		t.mu.Lock()
	}
	base, system := t.base, t.proxy == "system"
	t.gates[origin]++
	t.mu.Unlock()
	release := func() {
		t.mu.Lock()
		t.gates[origin]--
		if t.gates[origin] == 0 {
			delete(t.gates, origin)
		}
		if t.gates[origin] == t.limit-1 {
			t.wake()
		}
		retired := base != t.base
		t.mu.Unlock()
		if retired {
			base.CloseIdleConnections()
		}
	}
	parent := req.Context()
	if system {
		// NO_PROXY traffic still requires validated direct dialing.
		proxy, err := http.ProxyFromEnvironment(req)
		if err != nil {
			release()
			return nil, err
		}
		parent = context.WithValue(parent, systemProxyKey{}, proxy != nil)
	}
	ctx, cancel := context.WithCancel(parent)
	res, err := base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		cancel()
		release()
		return nil, err
	}
	res.Body = &heldBody{ReadCloser: res.Body, idle: t.idle, release: release, cancel: cancel, ctx: ctx, bandwidth: &t.bandwidth}
	return res, nil
}

type heldBody struct {
	io.ReadCloser
	ctx        context.Context
	bandwidth  *bucket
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
	if b.bandwidth != nil {
		p = b.bandwidth.block(p)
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
	// Time deliberately spent throttling is not a stalled network read.
	if b.bandwidth != nil && n > 0 {
		if waitErr := b.bandwidth.wait(b.ctx, n); waitErr != nil {
			return 0, waitErr
		}
	}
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

// Mirror rebuilds a cross-origin source from an allowlist so even a cached
// Cookie header from the decoded primary cannot follow it.
func Mirror(primary ipc.Source, raw string) (ipc.Source, string, error) {
	original, err := Parse(primary.URL)
	if err != nil {
		return ipc.Source{}, "", err
	}
	origin, _ := Origin(original)
	u, err := Parse(raw)
	if err != nil {
		return ipc.Source{}, "", err
	}
	next, _ := Origin(u)
	if next == origin {
		primary.URL = raw
		return primary, next, nil
	}
	clean := ipc.Source{URL: raw, Mirrors: primary.Mirrors}
	for _, h := range primary.Headers {
		if h[0] == "user-agent" {
			clean.Headers = append(clean.Headers, h)
		}
	}
	return clean, next, nil
}
