package httpdbg

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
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

func start(t *testing.T, origins ...string) *Server {
	t.Helper()
	s, err := Listen("127.0.0.1:0", origins, func(send func(ipc.Envelope)) Session {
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
	return s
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
	client := &http.Client{Timeout: 5 * time.Second}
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
		if srv, err := Listen("127.0.0.1:0", []string{origin}, nil); err == nil {
			srv.Close()
			t.Fatalf("allowed invalid origin %s", origin)
		}
	}
}

type wsClient struct {
	conn   net.Conn
	reader *bufio.Reader
}

func upgrade(t *testing.T, s *Server, origin string, status int) wsClient {
	t.Helper()
	conn, err := net.DialTimeout("tcp4", s.Addr(), 3*time.Second)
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
