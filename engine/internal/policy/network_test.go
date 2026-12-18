package policy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestNetworkAccess(t *testing.T) {
	for _, tc := range []struct {
		hosts                     []string
		loopback, private, public bool
	}{
		{[]string{"localhost", "LOCALHOST.", "x.LocalHost", "127.0.0.0", "127.255.255.255", "::1", "::ffff:127.1.2.3"}, true, false, false},
		{[]string{"10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.1", "fc00::", "fdff::1", "100.64.0.0", "100.127.255.255", "::ffff:c0a8:1"}, false, true, false},
		{[]string{"0.255.1.2", "0.0.0.0", "::", "169.254.169.254", "fe80::1", "febf::1", "224.0.0.1", "ff02::1", "240.0.0.1", "255.255.255.255",
			"198.18.0.1", "192.0.2.1", "198.51.100.1", "203.0.113.2", "2001:db8::1", "64:ff9b::7f00:1", "2002:7f00:1::", "::127.0.0.1", "fe80::1%en0",
			"127.1", "0x7f000001", "2130706433", "0177.0.0.1", "127.0.0.1.", "localhost..", "a..localhost"}, false, false, false},
		{[]string{"localhost.example", "notlocalhost", "xn--bcher-kva.example", "8.8.8.8", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "2606:4700:4700::1111"}, false, false, true},
	} {
		for _, host := range tc.hosts {
			for _, access := range []Access{{}, {AllowLoopback: true}, {AllowPrivateNetwork: true}, {true, true}} {
				want := tc.public || tc.loopback && access.AllowLoopback || tc.private && access.AllowPrivateNetwork
				if access.allowsHost(host) != want {
					t.Errorf("%s with %+v: want allowed=%v", host, access, want)
				}
			}
		}
	}
}

func TestDirectDialPinsValidatedAnswers(t *testing.T) {
	public := netip.MustParseAddr("8.8.8.8")
	public6 := netip.MustParseAddr("2606:4700:4700::1111")
	blocked := netip.MustParseAddr("::ffff:10.0.0.1")
	for _, tc := range []struct {
		name    string
		ips     []netip.Addr
		allowed bool
	}{
		{"empty", nil, false},
		{"mixed", []netip.Addr{public, blocked}, false},
		{"private", []netip.Addr{blocked}, false},
		{"fallback", []netip.Addr{public6, public}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls, dials := 0, 0
			lookup := func(_ context.Context, network, host string) ([]netip.Addr, error) {
				calls++
				if network != "ip" || host != "download.example" || calls != 1 {
					t.Fatalf("unexpected lookup %s %s #%d", network, host, calls)
				}
				return tc.ips, nil
			}
			dial := func(_ context.Context, network, addr string) (net.Conn, error) {
				if !tc.allowed || network != "tcp" || addr != netip.AddrPortFrom(tc.ips[dials], 443).String() {
					t.Fatalf("unexpected dial %s %s", network, addr)
				}
				dials++
				if dials == 1 {
					return nil, errors.New("IPv6 unavailable")
				}
				left, right := net.Pipe()
				right.Close()
				return left, nil
			}
			conn, err := Access{}.directDialer(lookup, dial)(t.Context(), "tcp", "download.example:443")
			if conn != nil {
				conn.Close()
			}
			if calls != 1 || tc.allowed && (err != nil || dials != 2) || !tc.allowed && !errors.Is(err, ErrDenied) {
				t.Fatal(calls, dials, err)
			}
		})
	}
}

func TestDirectAndProxyBlockTargetsBeforeDial(t *testing.T) {
	c := Client()
	defer c.CloseIdleConnections()
	for _, proxy := range []string{"", "system", "http://127.0.0.1:8080", "https://proxy.test", "socks5://proxy.test", ""} {
		if err := Configure(c, ipc.EngineConfig{ProxyURL: proxy, ConcurrencyPreset: ipc.Balanced}); err != nil {
			t.Fatal(err)
		}
		c.Transport.(*originTransport).base.DialContext = func(context.Context, string, string) (net.Conn, error) {
			t.Error("dialed blocked target")
			return nil, ErrDenied
		}
		for _, raw := range []string{"http://LOCALHOST./", "https://a.localhost", "http://[::ffff:127.0.0.1]", "http://[fd00::5]", "http://169.254.169.254", "http://0177.0.0.1", "http://10.0.0.1"} {
			if _, err := c.Get(raw); !errors.Is(err, ErrDenied) {
				t.Errorf("proxy %q target %s: %v", proxy, raw, err)
			}
		}
	}
}

func TestRedirectCanonicalAuthorityAndCredentials(t *testing.T) {
	request := func(raw string) *http.Request {
		r, err := http.NewRequest("GET", raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"Authorization", "Cookie", "Referer"} {
			r.Header.Set(name, "secret")
		}
		return r
	}
	for _, tc := range []struct {
		from, to     string
		denied, keep bool
	}{
		{"https://i.example", "https://İ.example", true, false},
		{"https://k.example", "https://K.example", true, false},
		{"https://xn--bcher-kva.example", "https://bücher.example", true, false},
		{"https://xn--bcher-kva.example", "https://XN--BCHER-KVA.Example:443", false, true},
		{"https://a.example", "https://a.example.", false, false},
		{"https://a.example", "http://a.example", false, false},
		{"https://a.example", "https://a.example:8443", false, false},
		{"https://a.example", "http://127.1", true, false},
		{"https://a.example", "http://[::1]", true, false},
		{"https://a.example", "http://metadata.localhost.", true, false},
		{"https://a.example", "http://192.168.0.1", true, false},
	} {
		from, to := request(tc.from), request(tc.to)
		err := Client().CheckRedirect(to, []*http.Request{from})
		if errors.Is(err, ErrDenied) != tc.denied {
			t.Errorf("%s -> %s: %v", tc.from, tc.to, err)
		}
		assertCredentials(t, to, tc.keep)
	}
}
