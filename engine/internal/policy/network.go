package policy

import (
	"context"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

// Access is fixed at process startup. Neither IPC nor a proxy change can
// grant additional access. Its zero value allows public destinations only.
type Access struct {
	AllowLoopback       bool
	AllowPrivateNetwork bool
}

var (
	shared     = netip.MustParsePrefix("100.64.0.0/10")
	globalIPv6 = netip.MustParsePrefix("2000::/3")
	// Special-use ranges that IsGlobalUnicast alone would admit, including
	// documentation, benchmarking and IPv4 transition mechanisms.
	reserved = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.88.99.0/24"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("2001::/23"),
		netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("2002::/16"),
		netip.MustParsePrefix("3fff::/20"),
	}
)

func (a Access) allowsIP(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	switch {
	case ip.IsLoopback():
		return a.AllowLoopback
	case ip.IsPrivate() || shared.Contains(ip):
		return a.AllowPrivateNetwork
	case !ip.IsGlobalUnicast() || ip.Is6() && !globalIPv6.Contains(ip):
		return false
	}
	for _, prefix := range reserved {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func (a Access) allowsHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return a.allowsIP(ip)
	}
	if !ipc.ValidDNSHost(host) {
		return false
	}
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	return a.AllowLoopback || (name != "localhost" && !strings.HasSuffix(name, ".localhost"))
}

// CheckSource rejects a forbidden mirror even before failover or checkpoint creation.
func (a Access) CheckSource(source ipc.Source) error {
	for _, raw := range append([]string{source.URL}, source.Mirrors...) {
		u, err := Parse(raw)
		if err != nil || !a.allowsHost(u.Hostname()) {
			return ErrDenied
		}
	}
	return nil
}

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)
type dialFunc func(context.Context, string, string) (net.Conn, error)

// Resolve once per new connection. Check the entire answer set before the
// first dial and never pass a DNS name to the underlying dialer.
func (a Access) directDialer(lookup lookupFunc, dial dialFunc) dialFunc {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || !a.allowsHost(host) {
			return nil, ErrDenied
		}
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		if ip, err := netip.ParseAddr(host); err == nil {
			return dial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		ips, err := lookup(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, ErrDenied
		}
		for _, ip := range ips {
			if !a.allowsIP(ip) {
				return nil, ErrDenied
			}
		}
		// Keep a stalled first address from consuming the entire dial budget.
		deadline, _ := ctx.Deadline()
		for i, ip := range ips {
			budget := time.Until(deadline) / time.Duration(len(ips)-i)
			attempt, stop := context.WithTimeout(ctx, max(budget, 2*time.Second))
			var conn net.Conn
			conn, err = dial(attempt, network, net.JoinHostPort(ip.Unmap().String(), port))
			stop()
			if err == nil || ctx.Err() != nil {
				return conn, err
			}
		}
		return nil, err
	}
}
