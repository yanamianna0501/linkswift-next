//go:build integration

package integration

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

// Complete CONNECT locally and serve the tunneled request. The target name
// should reach the proxy intact, even when it has no local DNS record.
func serveSOCKS(listener net.Listener) error {
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	expect := func(want []byte) error {
		got := make([]byte, len(want))
		if _, err := io.ReadFull(conn, got); err != nil {
			return err
		}
		if !bytes.Equal(got, want) {
			return fmt.Errorf("unexpected SOCKS5 frame %x", got)
		}
		return nil
	}
	if err := expect([]byte{5, 1, 0}); err != nil {
		return err
	}
	if _, err = conn.Write([]byte{5, 0}); err != nil {
		return err
	}
	const target = "fixture.invalid"
	request := append([]byte{5, 1, 0, 3, byte(len(target))}, target...)
	if err := expect(append(request, 0, 80)); err != nil {
		return err
	}
	if _, err = conn.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 80}); err != nil {
		return err
	}
	req, err := http.ReadRequest(bufio.NewReader(conn))
	if err != nil {
		return err
	}
	defer req.Body.Close()
	if req.Host != target || req.URL.Path != "/file" || req.Header.Get("Range") != "bytes=0-0" {
		return fmt.Errorf("unexpected probe %v", req)
	}
	_, err = io.WriteString(conn, "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 3\r\n\r\nabc")
	return err
}

func TestLiveSOCKSProxy(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() { done <- serveSOCKS(listener) }()
	dir := t.TempDir()
	h := startHost(t, t.TempDir(), dir)
	h.request(t, "set_config", map[string]any{"config": map[string]string{"proxyUrl": "socks5://" + listener.Addr().String()}})
	f := fixture{ID: "abc", Name: "test.txt", Size: "3", SHA256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
	id := h.submit(t, f, at("http://fixture.invalid/file"))
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("SOCKS proxy not used")
	}
	assertPublished(t, dir, f, h.wait(t, id, "completed"))
}
