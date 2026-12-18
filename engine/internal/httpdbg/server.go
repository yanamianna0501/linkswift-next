// Package httpdbg serves the optional loopback debug transport.
package httpdbg

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

var extensionOrigin = regexp.MustCompile(`^chrome-extension://[a-p]{32}$`)

// Session dispatches requests and owns subscriptions for one client.
type Session interface {
	Handle(context.Context, ipc.Request)
	Close()
}

const writeTimeout = 10 * time.Second

// Server owns a bound listener and the connections upgraded through it.
type Server struct {
	listener   net.Listener
	http       *http.Server
	origins    map[string]struct{}
	token      string
	newSession func(func(ipc.Envelope)) Session

	mu                 sync.Mutex
	sockets            map[net.Conn]struct{}
	wsTotal, wsPending int
	closed             bool
}

// Listen binds the debug server and generates an independent launch token.
// The caller must publish the token to the local operator and call Serve.
// A session must treat envelopes as immutable once it sends them.
func Listen(addr string, allowedOrigins []string, newSession func(func(ipc.Envelope)) Session) (*Server, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" {
		return nil, errors.New("debug HTTP requires a 127.0.0.1 address with a port")
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		return nil, err
	}
	s, err := NewServer(listener, allowedOrigins, newSession)
	if err != nil {
		listener.Close()
	}
	return s, err
}

// NewServer wraps an already bound IPv4 loopback listener.
func NewServer(listener net.Listener, allowedOrigins []string, newSession func(func(ipc.Envelope)) Session) (*Server, error) {
	host, _, err := net.SplitHostPort(listener.Addr().String())
	if err != nil || host != "127.0.0.1" {
		return nil, errors.New("expected IPv4 loopback listener")
	}
	origins := make(map[string]struct{}, len(allowedOrigins))
	for _, origin := range allowedOrigins {
		if !validOrigin(origin) {
			return nil, errors.New("invalid debug origin")
		}
		origins[origin] = struct{}{}
	}
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, errors.New("could not generate debug token")
	}
	server := &Server{
		listener: listener, token: base64.RawURLEncoding.EncodeToString(secret[:]),
		origins: origins, newSession: newSession, sockets: make(map[net.Conn]struct{}),
	}
	server.http = &http.Server{
		Handler: server, ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout: 5 * time.Second, WriteTimeout: writeTimeout,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10,
		ErrorLog: log.New(io.Discard, "", 0),
	}
	return server, nil
}

func validOrigin(origin string) bool {
	if extensionOrigin.MatchString(origin) {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") &&
		u.Hostname() != "" && u.User == nil && origin == u.Scheme+"://"+u.Host
}

func (s *Server) allowsOrigin(origin string) bool {
	if len(s.origins) == 0 {
		return extensionOrigin.MatchString(origin)
	}
	_, allowed := s.origins[origin]
	return allowed
}

func (s *Server) Addr() string  { return s.listener.Addr().String() }
func (s *Server) Token() string { return s.token }

func (s *Server) Serve() error {
	err := s.http.Serve(s.listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (s *Server) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	for conn := range s.sockets {
		_ = conn.Close()
	}
	err := s.http.Close()
	_ = s.listener.Close()
	return err
}

func (s *Server) matchesToken(token string) bool {
	return subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) == 1
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Host != s.Addr() || r.URL.IsAbs() {
		http.Error(w, "invalid host", http.StatusForbidden)
		return
	}
	origins := r.Header.Values("Origin")
	if len(origins) != 1 || !s.allowsOrigin(origins[0]) {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" {
		http.NotFound(w, r)
		return
	}

	switch r.URL.Path {
	case "/v1/rpc":
		w.Header().Set("Access-Control-Allow-Origin", origins[0])
		w.Header().Add("Vary", "Origin")
		s.rpc(w, r)
	case "/v1/events":
		s.events(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) rpc(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodOptions:
		method := r.Header.Get("Access-Control-Request-Method")
		if method != http.MethodPost || !rpcPreflightHeaders(r.Header.Values("Access-Control-Request-Headers")) {
			http.Error(w, "invalid preflight", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Methods", http.MethodPost)
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Add("Vary", "Access-Control-Request-Method")
		w.Header().Add("Vary", "Access-Control-Request-Headers")
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodPost:
	default:
		w.Header().Set("Allow", "POST, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	auth := r.Header.Values("Authorization")
	if len(auth) != 1 || !strings.HasPrefix(auth[0], "Bearer ") || !s.matchesToken(auth[0][len("Bearer "):]) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ipc.MaxFrameBytes))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	request, err := ipc.DecodeRequest(body)
	if err != nil || request.Op == "subscribe" {
		http.Error(w, "invalid RPC request", http.StatusBadRequest)
		return
	}

	replies := make(chan ipc.Envelope, 1)
	session := s.newSession(func(envelope ipc.Envelope) {
		if reply, ok := envelope.(ipc.Reply); ok && reply.ValidFor(request) {
			select {
			case replies <- reply:
			default:
			}
		}
	})
	defer session.Close()
	controller := http.NewResponseController(w)
	if request.Op == "pick_directory" {
		// The user may leave the folder dialog open beyond normal RPC deadlines.
		_ = controller.SetWriteDeadline(time.Time{})
	}
	session.Handle(r.Context(), request)
	if request.Op == "pick_directory" {
		_ = controller.SetWriteDeadline(time.Now().Add(writeTimeout))
	}
	select {
	case reply := <-replies:
		data, err := ipc.EncodeEnvelope(reply)
		if err == nil {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(data)
			return
		}
	default:
	}
	http.Error(w, "RPC response unavailable", http.StatusInternalServerError)
}

func rpcPreflightHeaders(values []string) bool {
	for _, value := range values {
		for field := range strings.SplitSeq(value, ",") {
			switch strings.ToLower(strings.TrimSpace(field)) {
			case "authorization", "content-type":
			default:
				return false
			}
		}
	}
	return true
}
