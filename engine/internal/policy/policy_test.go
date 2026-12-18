package policy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

func TestRedirectCredentialsNeverReturnAfterCrossingOrigin(t *testing.T) {
	var network testnet.Network
	var primaryURL string
	ready := make(chan struct{})
	secondary := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertCredentials(t, r, false)
		<-ready
		http.Redirect(w, r, primaryURL+"/returned", http.StatusFound)
	}))

	primary := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			assertCredentials(t, r, true)
			http.Redirect(w, r, "/same", http.StatusFound)
		case "/same":
			assertCredentials(t, r, true)
			http.Redirect(w, r, secondary, http.StatusFound)
		case "/returned":
			assertCredentials(t, r, false)
			w.WriteHeader(http.StatusNoContent)
		}
	}))

	primaryURL = primary
	close(ready)
	client := Access{AllowLoopback: true}.Client()
	client.Transport.(*originTransport).base.DialContext = network.DialContext
	defer client.CloseIdleConnections()
	req, err := Request(context.Background(), ipc.Source{
		URL:     primary + "/?private=1",
		Headers: []ipc.Header{{"authorization", "secret"}, {"referer", "https://example.org/private"}},
		Cookies: []ipc.Cookie{{Name: "session", Value: "secret"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("unexpected response status %d", res.StatusCode)
	}
}

func assertCredentials(t *testing.T, r *http.Request, present bool) {
	t.Helper()
	for _, name := range []string{"Cookie", "Authorization", "Referer"} {
		if (r.Header.Get(name) != "") != present {
			t.Errorf("%s credential presence at %q did not match policy", name, r.URL.Path)
		}
	}
}

func TestRedirectLimitAndDestination(t *testing.T) {
	for _, target := range []string{"/", "file:///etc/hosts", "http://user:password@127.0.0.1/"} {
		t.Run(strings.Split(target, ":")[0], func(t *testing.T) {
			var network testnet.Network
			var count atomic.Int32
			s := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count.Add(1)
				http.Redirect(w, r, target, http.StatusFound)
			}))

			c := Access{AllowLoopback: true}.Client()
			c.Transport.(*originTransport).base.DialContext = network.DialContext
			defer c.CloseIdleConnections()
			res, err := c.Get(s)
			if res != nil {
				res.Body.Close()
			}
			if !errors.Is(err, ErrDenied) {
				t.Fatalf("redirect error = %v", err)
			}
			want := int32(1)
			if target == "/" {
				want = 6
			}
			if got := count.Load(); got != want {
				t.Errorf("requests = %d, want %d", got, want)
			}
		})
	}
}

func TestIdleTimeoutResetsOnBodyProgress(t *testing.T) {
	var network testnet.Network
	url := network.Serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for range 6 {
			io.WriteString(w, "x")
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				return
			case <-time.After(50 * time.Millisecond):
			}
		}
		<-r.Context().Done()
	}))
	client := Access{AllowLoopback: true}.client(200 * time.Millisecond)
	client.Timeout = 3 * time.Second
	transport := client.Transport.(*originTransport)
	transport.base.DialContext = network.DialContext
	defer client.CloseIdleConnections()
	res, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	data, err := io.ReadAll(res.Body)
	res.Body.Close()
	res.Body.Close()
	if err == nil || string(data) != "xxxxxx" || time.Since(start) > 2*time.Second {
		t.Fatal(string(data), err, time.Since(start))
	}
	transport.mu.Lock()
	defer transport.mu.Unlock()
	if len(transport.gates) != 0 {
		t.Fatal("stalled request leaked its origin slot")
	}
}

func TestIdleTimerExcludesConsumerDelay(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	body := &heldBody{ReadCloser: io.NopCloser(strings.NewReader("ab")), cancel: cancel, idle: 20 * time.Millisecond, release: func() {}}
	defer body.Close()
	var buf [1]byte
	if _, err := body.Read(buf[:]); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * body.idle)
	if ctx.Err() != nil {
		t.Fatal("disk latency counted as network time")
	}
	if _, err := body.Read(buf[:]); err != nil || buf[0] != 'b' {
		t.Fatal(buf, err)
	}
}
