package policy

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestRedirectCredentialsNeverReturnAfterCrossingOrigin(t *testing.T) {
	var primaryURL string
	ready := make(chan struct{})
	secondary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertCredentials(t, r, false)
		<-ready
		http.Redirect(w, r, primaryURL+"/returned", http.StatusFound)
	}))
	defer secondary.Close()
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			assertCredentials(t, r, true)
			http.Redirect(w, r, "/same", http.StatusFound)
		case "/same":
			assertCredentials(t, r, true)
			http.Redirect(w, r, secondary.URL, http.StatusFound)
		case "/returned":
			assertCredentials(t, r, false)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer primary.Close()
	primaryURL = primary.URL
	close(ready)
	client := Client()
	defer client.CloseIdleConnections()
	req, err := Request(context.Background(), ipc.Source{
		URL:     primary.URL + "/?private=1",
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
			var count atomic.Int32
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count.Add(1)
				http.Redirect(w, r, target, http.StatusFound)
			}))
			defer s.Close()
			c := Client()
			defer c.CloseIdleConnections()
			res, err := c.Get(s.URL)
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
