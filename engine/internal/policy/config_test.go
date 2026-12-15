package policy

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

func TestSOCKS5Connect(t *testing.T) {
	for _, tc := range []struct {
		target  string
		address []byte
	}{
		{"127.0.0.1:443", []byte{1, 127, 0, 0, 1}},
		{"[::1]:443", append(append([]byte{4}, make([]byte, 15)...), 1)},
		{"example.test:443", append([]byte{3, 12}, "example.test"...)},
	} {
		greeting := []byte{5, 0, 5, 0, 0}
		response := append(append(append(greeting, tc.address...), 1, 187), 42)
		reader := bytes.NewReader(response)
		var writes bytes.Buffer
		if err := socksConnect(struct {
			io.Reader
			io.Writer
		}{reader, &writes}, tc.target); err != nil {
			t.Fatal(err)
		}
		want := append(append([]byte{5, 1, 0, 5, 1, 0}, tc.address...), 1, 187)
		if !bytes.Equal(writes.Bytes(), want) || reader.Len() != 1 {
			t.Fatal(writes.Bytes(), reader.Len())
		}
	}
	for _, bad := range [][]byte{{5, 2}, {4, 0}, {5, 0, 5, 1, 0, 1}, {5, 0, 5, 0, 1, 1}, {5, 0, 5, 0, 0, 2}, {5, 0, 5, 0, 0, 3, 8, 1}, {5, 0, 5, 0, 0, 1, 0}} {
		if socksConnect(struct {
			io.Reader
			io.Writer
		}{bytes.NewReader(bad), io.Discard}, "example.test:80") == nil {
			t.Error("accepted malformed response", bad)
		}
	}
}

func TestLiveProxyAndOriginGate(t *testing.T) {
	var network testnet.Network
	proxy := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Host != "target.invalid" {
			t.Errorf("missing absolute target %v", r.URL)
		}
		io.WriteString(w, "proxy")
	}))
	c := Client()
	defer c.CloseIdleConnections()
	c.Timeout = 5 * time.Second
	transport := c.Transport.(*originTransport)
	cfg := ipc.EngineConfig{ProxyURL: proxy, ConcurrencyPreset: ipc.Conservative}
	if err := Configure(c, cfg); err != nil {
		t.Fatal(err)
	}
	transport.base.DialContext = network.DialContext
	get := func() *http.Response {
		res, err := c.Get("http://target.invalid/a")
		if err != nil {
			t.Error(err)
			return nil
		}
		return res
	}
	var live []*http.Response
	for range 4 {
		live = append(live, get())
	}
	ready := make(chan *http.Response, 1)
	go func() { ready <- get() }()
	select {
	case <-ready:
		t.Fatal("exceeded conservative origin limit")
	case <-time.After(60 * time.Millisecond):
	}
	cfg.ConcurrencyPreset = ipc.Aggressive
	if err := Configure(c, cfg); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-ready:
		live = append(live, r)
	case <-time.After(time.Second):
		t.Fatal("gate did not wake")
	}
	for _, url := range []string{"system", "https://example.test", "socks5://example.test", ""} {
		cfg.ProxyURL = url
		previous := transport.base
		if err := Configure(c, cfg); err != nil || previous == transport.base {
			t.Fatal("transport swap", url, err)
		}
		if (transport.base.Proxy != nil) != (url == "system" || strings.HasPrefix(url, "https:")) {
			t.Fatal(url)
		}
	}
	for _, res := range live {
		if res == nil {
			t.Fatal("missing response")
		}
		b, err := io.ReadAll(res.Body)
		res.Body.Close()
		if string(b) != "proxy" || err != nil {
			t.Fatal(string(b), err)
		}
	}
	cfg.ProxyURL = "http://user:pass@proxy"
	if !errors.Is(Configure(c, cfg), ErrDenied) {
		t.Fatal("accepted embedded credentials")
	}
}

func TestGlobalBucketLiveRateAndCancellation(t *testing.T) {
	var b bucket
	b.set(100)
	done := make(chan error, 2)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	start := time.Now()
	for range 2 {
		go func() { done <- b.wait(ctx, 20) }()
	}
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if elapsed := time.Since(start); elapsed < 300*time.Millisecond {
		t.Fatal("readers did not share bandwidth", elapsed)
	}
	b.set(1)
	stopped, stop := context.WithCancel(ctx)
	go func() { done <- b.wait(stopped, 100) }()
	time.Sleep(10 * time.Millisecond)
	stop()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("throttle not canceled")
	}
	go func() { done <- b.wait(ctx, 100) }()
	time.Sleep(10 * time.Millisecond)
	b.set(0)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("rate change not applied")
	}
}
