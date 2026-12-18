package httpdbg

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

const (
	testOrigin       = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
	otherOrigin      = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	requestID        = "12345678-0000-4000-8000-123456789abc"
	jobID            = "12345678-0000-4000-8000-123456789abd"
	getRequest       = `{"v":1,"id":"` + requestID + `","op":"get","jobId":"` + jobID + `"}`
	subscribeRequest = `{"v":1,"id":"` + requestID + `","op":"subscribe","jobId":"` + jobID + `","afterSeq":"0"}`
)

type testSession struct {
	send func(ipc.Envelope)
}

func (s testSession) Handle(_ context.Context, req ipc.Request) {
	if req.Op == "pick_directory" {
		s.send(ipc.Reply{V: 1, ID: req.ID, OK: true, Directory: &ipc.DirectorySelection{Cancelled: true}})
		return
	}
	snapshot := ipc.Snapshot{JobID: req.JobID, Phase: "queued", Mode: "unknown"}
	s.send(ipc.Reply{V: 1, ID: req.ID, OK: true, Snapshot: &snapshot})
	if req.Op == "subscribe" {
		progress := snapshot
		progress.Seq++
		s.send(ipc.Event{V: 1, Event: "progress", Snapshot: progress})
	}
}

func (testSession) Close() {}

func TestPickDirectoryRPC(t *testing.T) {
	const payload = `{"v":1,"id":"` + requestID + `","op":"pick_directory","title":"Select folder"}`
	s := &Server{token: "test-token", newSession: func(send func(ipc.Envelope)) Session {
		return testSession{send: send}
	}}
	r := httptest.NewRequest(http.MethodPost, "/v1/rpc", strings.NewReader(payload))
	r.Header.Set("Authorization", "Bearer "+s.token)
	w := httptest.NewRecorder()
	s.rpc(w, r)
	envelope, err := ipc.DecodeEnvelope(w.Body.Bytes())
	reply, ok := envelope.(ipc.Reply)
	if w.Code != http.StatusOK || err != nil || !ok || !reply.OK || reply.ID != requestID ||
		reply.Directory == nil || !reply.Directory.Cancelled || reply.Directory.Path != nil {
		t.Fatalf("picker RPC status = %d, payload = %q, error = %v", w.Code, w.Body, err)
	}
}

type debugServer struct {
	*Server
	network *testnet.Network
}

func start(t *testing.T, origins ...string) *debugServer {
	t.Helper()
	n := new(testnet.Network)
	s, err := NewServer(n.Listen(t), origins, func(send func(ipc.Envelope)) Session {
		return testSession{send: send}
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.Serve() }()
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return &debugServer{s, n}
}

func TestRPC(t *testing.T) {
	t.Parallel()
	s := start(t)
	second := start(t)
	if len(s.Token()) != 43 || s.Token() == second.Token() {
		t.Fatal("expected an independent 32-byte launch token")
	}
	secret := "Bearer " + s.Token()
	cases := []struct {
		name, method, host, origin, auth, body string
		status                                 int
	}{
		{"ok", "POST", s.Addr(), testOrigin, secret, getRequest, 200},
		{"invalid host", "POST", "localhost", testOrigin, secret, getRequest, 403},
		{"unknown origin", "POST", s.Addr(), "https://example.org", secret, getRequest, 403},
		{"invalid extension id", "POST", s.Addr(), "chrome-extension://qrstuvwxyz", secret, getRequest, 403},
		{"missing origin", "POST", s.Addr(), "", secret, getRequest, 403},
		{"bad auth", "POST", s.Addr(), testOrigin, "Bearer wrong", getRequest, 401},
		{"different launch", "POST", s.Addr(), testOrigin, "Bearer " + second.Token(), getRequest, 401},
		{"missing auth", "POST", s.Addr(), testOrigin, "", getRequest, 401},
		{"wrong HTTP method", "GET", s.Addr(), testOrigin, secret, getRequest, 405},
		{"unknown field", "POST", s.Addr(), testOrigin, secret, getRequest[:len(getRequest)-1] + `,"extra":true}`, 400},
		{"oversized", "POST", s.Addr(), testOrigin, secret, strings.Repeat(" ", ipc.MaxFrameBytes+1), 413},
		{"subscription over HTTP", "POST", s.Addr(), testOrigin, secret, subscribeRequest, 400},
		{"preflight", "OPTIONS", s.Addr(), testOrigin, "", "", 204},
	}
	client := s.network.Client()
	client.Timeout = 5 * time.Second
	defer client.CloseIdleConnections()
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			req, err := http.NewRequest(test.method, "http://"+s.Addr()+"/v1/rpc", strings.NewReader(test.body))
			if err != nil {
				t.Fatal(err)
			}
			req.Host = test.host
			req.Header.Set("Origin", test.origin)
			req.Header.Set("Authorization", test.auth)
			if test.method == http.MethodOptions {
				req.Header.Set("Access-Control-Request-Method", "POST")
				req.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			data, err := io.ReadAll(res.Body)
			if err != nil || res.StatusCode != test.status {
				t.Fatalf("got status %s and error %v", res.Status, err)
			}
			if res.StatusCode == http.StatusNoContent &&
				(res.Header.Get("Access-Control-Allow-Origin") != testOrigin ||
					res.Header.Get("Access-Control-Allow-Headers") != "Authorization, Content-Type") {
				t.Fatal("missing preflight headers")
			}
			if res.StatusCode == http.StatusOK {
				envelope, err := ipc.DecodeEnvelope(data)
				reply, ok := envelope.(ipc.Reply)
				if err != nil || !ok || reply.ID != requestID || !reply.OK {
					t.Fatalf("invalid reply: %v", err)
				}
			}
		})
	}
}

func TestAllowedOrigins(t *testing.T) {
	t.Parallel()
	s := start(t, testOrigin, "https://debug.example")
	if !s.allowsOrigin(testOrigin) || !s.allowsOrigin("https://debug.example") ||
		s.allowsOrigin(otherOrigin) || s.allowsOrigin("https://debug.example/suffix") {
		t.Fatal("explicit origins must match exactly")
	}
	for _, address := range []string{"0.0.0.0:0", "localhost:0", "[::1]:0"} {
		if srv, err := Listen(address, nil, nil); err == nil {
			srv.Close()
			t.Fatalf("bound noncanonical address %s", address)
		}
	}
	for _, origin := range []string{"*", "null", "https://a.example/", "https://a.example?token=x"} {
		l := s.network.Listen(t)
		defer l.Close()
		if srv, err := NewServer(l, []string{origin}, nil); err == nil {
			srv.Close()
			t.Fatalf("allowed invalid origin %s", origin)
		}
	}
}

type wsClient struct {
	conn   net.Conn
	reader *bufio.Reader
}

func upgrade(t *testing.T, s *debugServer, origin string, status int) wsClient {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	conn, err := s.network.DialContext(ctx, "tcp4", s.Addr())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(6 * time.Second))
	_, err = fmt.Fprintf(conn, "GET /v1/events HTTP/1.1\r\nHost: %s\r\nOrigin: %s\r\n"+
		"Upgrade: websocket\r\nConnection: keep-alive, Upgrade\r\n"+
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
		s.Addr(), origin)
	if err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != status {
		t.Fatalf("got status %s, want %d", res.Status, status)
	}
	if status == 101 && res.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatal("invalid upgrade response")
	}
	return wsClient{conn: conn, reader: reader}
}

func (client wsClient) send(t *testing.T, frame byte, payload string) {
	t.Helper()
	mask := []byte{1, 8, 2, 4}
	var header []byte
	if len(payload) <= 125 {
		header = []byte{frame, 0x80 | byte(len(payload))}
	} else {
		header = []byte{frame, 0x80 | 126, byte(len(payload) >> 8), byte(len(payload))}
	}
	header = append(header, mask...)
	for i := range len(payload) {
		header = append(header, payload[i]^mask[i%len(mask)])
	}
	if _, err := client.conn.Write(header); err != nil {
		t.Fatal(err)
	}
}

func (client wsClient) read(t *testing.T, opcode byte) []byte {
	t.Helper()
	var header [2]byte
	if _, err := io.ReadFull(client.reader, header[:]); err != nil {
		t.Fatal(err)
	}
	if header[0] != 0x80|opcode || header[1]&0x80 != 0 {
		t.Fatalf("unexpected frame header (%02x %02x), expected opcode %d", header[0], header[1], opcode)
	}
	size := int(header[1])
	if size == 126 {
		if _, err := io.ReadFull(client.reader, header[:]); err != nil {
			t.Fatal(err)
		}
		size = int(binary.BigEndian.Uint16(header[:]))
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(client.reader, payload); err != nil {
		t.Fatal(err)
	}
	return payload
}

func TestSubscription(t *testing.T) {
	t.Parallel()
	s := start(t)
	upgrade(t, s, "https://example.invalid", 403)
	client := upgrade(t, s, testOrigin, 101)
	client.send(t, wsText, `{"type":"auth","`)
	client.send(t, 0x80|wsContinuation, `token":"`+s.Token()+`"}`)
	client.send(t, 0x80|wsText, subscribeRequest)
	data := client.read(t, wsText)
	if envelope, err := ipc.DecodeEnvelope(data); err != nil {
		t.Fatal(err)
	} else if reply, ok := envelope.(ipc.Reply); !ok || reply.ID != requestID || !reply.OK {
		t.Fatal("expected subscription reply before events")
	}
	data = client.read(t, wsText)
	if envelope, err := ipc.DecodeEnvelope(data); err != nil {
		t.Fatal(err)
	} else if event, ok := envelope.(ipc.Event); !ok || event.Snapshot.Seq != 1 {
		t.Fatal("expected event after reply")
	}
	client.send(t, 0x80|wsPing, "ping")
	if data := client.read(t, wsPong); string(data) != "ping" {
		t.Fatal("server did not echo ping")
	}
	client.send(t, 0x80|wsText, getRequest)
	data = client.read(t, wsClose)
	if len(data) != 2 || binary.BigEndian.Uint16(data) != 1008 {
		t.Fatal("non-subscription request did not close websocket")
	}
}

func TestWebSocketAuthentication(t *testing.T) {
	t.Parallel()
	s := start(t)
	frames := map[string]string{
		"wrong token":           `{"type":"auth","token":"wrong"}`,
		"missing type":          `{"token":"` + s.Token() + `"}`,
		"subscribe before auth": subscribeRequest,
		"timeout":               "",
	}
	for name, frame := range frames {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			client := upgrade(t, s, testOrigin, 101)
			if frame != "" {
				client.send(t, 0x80|wsText, frame)
			}
			payload := client.read(t, wsClose)
			if len(payload) != 2 || binary.BigEndian.Uint16(payload) != 1008 {
				t.Fatal("unauthenticated connection remained open")
			}
		})
	}
}

func TestFragmentedMessageBoundary(t *testing.T) {
	for _, extra := range []int{0, 1} {
		var data bytes.Buffer
		for _, size := range []int{ipc.MaxFrameBytes / 2, ipc.MaxFrameBytes/2 + extra} {
			op := byte(wsText)
			if data.Len() > 0 {
				op = 0x80 | wsContinuation
			}
			data.Write([]byte{op, 0xff})
			binary.Write(&data, binary.BigEndian, uint64(size))
			data.Write(make([]byte, 4))
			data.WriteString(strings.Repeat("x", size))
		}
		ws := &socket{stream: bufio.NewReadWriter(bufio.NewReader(&data), bufio.NewWriter(io.Discard))}
		payload, err := ws.readMessage(ipc.MaxFrameBytes, false)
		if extra == 0 && (err != nil || len(payload) != ipc.MaxFrameBytes) || extra == 1 && err != closeCode(1009) {
			t.Fatal(len(payload), err)
		}
	}
}

func TestSocketBackpressureAndHeartbeat(t *testing.T) {
	for _, mode := range []string{"overflow", "slow", "idle"} {
		t.Run(mode, func(t *testing.T) {
			server, client := net.Pipe()
			defer client.Close()
			client.SetDeadline(time.Now().Add(2 * time.Second))
			ws := &socket{conn: server, stream: bufio.NewReadWriter(bufio.NewReader(server), bufio.NewWriter(server)), idle: 300 * time.Millisecond, writeTimeout: 100 * time.Millisecond}
			s := &Server{newSession: func(send func(ipc.Envelope)) Session {
				n := map[string]int{"overflow": 65, "slow": 1}[mode]
				for range n {
					send(ipc.Reply{ID: requestID, V: 1, Error: "IO"})
				}
				return testSession{send: send}
			}}
			done := make(chan struct{})
			go func() { s.subscribe(t.Context(), ws); close(done) }()
			switch mode {
			case "overflow":
				c := wsClient{conn: client, reader: bufio.NewReader(client)}
				for received := 0; received < 65; {
					first, err := c.reader.Peek(1)
					if err != nil {
						t.Fatal(err)
					}
					switch first[0] {
					case 0x80 | wsPing:
						c.send(t, 0x80|wsPong, string(c.read(t, wsPing)))
						continue
					case 0x80 | wsPong:
						c.read(t, wsPong)
						continue
					}
					received++
					v, err := ipc.DecodeEnvelope(c.read(t, wsText))
					if err != nil || v.(ipc.Reply).ID != requestID {
						t.Fatal(v, err)
					}
				}
				client.Close()
			case "idle":
				c := wsClient{conn: client, reader: bufio.NewReader(client)}
				c.read(t, wsPing)
				c.send(t, 0x80|wsPong, "")
				c.read(t, wsPing)
				if _, err := io.Copy(io.Discard, c.reader); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("stale socket remained open")
			}
		})
	}
}

func TestConcurrentShutdown(t *testing.T) {
	s := start(t)
	client := upgrade(t, s, testOrigin, 101)
	client.send(t, 0x80|wsText, `{"type":"auth","token":"`+s.Token()+`"}`)
	client.send(t, 0x80|wsText, subscribeRequest)
	client.read(t, wsText)
	done := make(chan error, 8)
	for range cap(done) {
		go func() { done <- s.Close() }()
	}
	for range cap(done) {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := io.Copy(io.Discard, client.reader); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
}

func waitForSlots(t *testing.T, s *Server, pending, total int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		s.mu.Lock()
		p, n := s.wsPending, s.wsTotal
		s.mu.Unlock()
		if p == pending && n == total {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("pending/total = %d/%d, want %d/%d", p, n, pending, total)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestPendingQuotaBeforeUpgrade(t *testing.T) {
	t.Parallel()
	s := start(t)
	var clients []wsClient
	for range maxPendingWS {
		clients = append(clients, upgrade(t, s, testOrigin, 101))
	}
	upgrade(t, s, testOrigin, 429)
	clients[0].send(t, 0x80|wsText, `{}`)
	clients[0].read(t, wsClose)
	waitForSlots(t, s.Server, maxPendingWS-1, maxPendingWS-1)
	replacement := upgrade(t, s, testOrigin, 101)
	replacement.conn.Close()
	for _, c := range clients[1:] {
		c.read(t, wsClose) // auth timeout
	}
	waitForSlots(t, s.Server, 0, 0)
	upgrade(t, s, testOrigin, 101)
}

func TestAuthenticatedQuotaBeforeUpgrade(t *testing.T) {
	t.Parallel()
	s := start(t)
	var clients []wsClient
	for range maxTotalWS {
		c := upgrade(t, s, testOrigin, 101)
		c.send(t, 0x80|wsText, `{"type":"auth","token":"`+s.Token()+`"}`)
		c.send(t, 0x80|wsPing, "ready")
		c.read(t, wsPong)
		clients = append(clients, c)
	}
	waitForSlots(t, s.Server, 0, maxTotalWS)
	upgrade(t, s, testOrigin, 429)
	clients[0].conn.Close()
	waitForSlots(t, s.Server, 0, maxTotalWS-1)
	upgrade(t, s, testOrigin, 101)
	upgrade(t, s, testOrigin, 429)
	s.Close()
	waitForSlots(t, s.Server, 0, 0)
}

func TestHijackFailureReleasesQuota(t *testing.T) {
	s := &Server{}
	r := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	r.Header.Set("Connection", "upgrade")
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Sec-WebSocket-Version", "13")
	r.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	w := httptest.NewRecorder()
	s.events(w, r)
	if w.Code != 500 {
		t.Fatal(w.Code)
	}
	waitForSlots(t, s, 0, 0)
}
