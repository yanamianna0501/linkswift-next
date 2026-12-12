// Package testnet provides HTTP test listeners for environments where the OS
// disallows binding loopback TCP. HTTP parsing, deadlines, cancellation and
// connection shutdown still run through net/http and full duplex connections.
package testnet

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"syscall"
	"testing"
)

type Network struct {
	mu    sync.Mutex
	pipes map[string]*listener
}

type listener struct {
	addr  *net.TCPAddr
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func (l *listener) Addr() net.Addr { return l.addr }
func (l *listener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *listener) Close() error { l.once.Do(func() { close(l.done) }); return nil }

func (n *Network) Listen(t testing.TB) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err == nil {
		return l
	}
	if !errors.Is(err, syscall.EPERM) && !errors.Is(err, syscall.EACCES) {
		t.Fatal(err)
	}
	t.Logf("using net.Pipe for loopback: %v", err)
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.pipes == nil {
		n.pipes = make(map[string]*listener)
	}
	p := &listener{addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 20000 + len(n.pipes)}, conns: make(chan net.Conn), done: make(chan struct{})}
	n.pipes[p.addr.String()] = p
	return p
}

func (n *Network) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	n.mu.Lock()
	l := n.pipes[addr]
	n.mu.Unlock()
	if l == nil {
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	client, server := net.Pipe()
	select {
	case l.conns <- server:
		return client, nil
	case <-l.done:
	case <-ctx.Done():
	}
	client.Close()
	server.Close()
	return nil, net.ErrClosed
}

func (n *Network) Client() *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: n.DialContext}}
}

func (n *Network) Serve(t testing.TB, h http.Handler) string {
	t.Helper()
	l := n.Listen(t)
	s := &http.Server{Handler: h}
	go s.Serve(l)
	t.Cleanup(func() { s.Close(); l.Close() })
	return "http://" + l.Addr().String()
}
