package httpdbg

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

const websocketGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	maxPendingWS   = 8
	maxTotalWS     = 32
	wsIdle         = 60 * time.Second
	wsContinuation = 0
	wsText         = 1
	wsBinary       = 2
	wsClose        = 8
	wsPing         = 9
	wsPong         = 10
)

type socket struct {
	conn         net.Conn
	stream       *bufio.ReadWriter
	writeMu      sync.Mutex
	closed       bool
	idle         time.Duration
	writeTimeout time.Duration
}

type closeCode uint16

func (err closeCode) Error() string { return "websocket closed" }

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.ProtoMajor != 1 || r.ProtoMinor < 1 ||
		!hasHeaderToken(r.Header.Values("Connection"), "upgrade") ||
		!hasHeaderToken(r.Header.Values("Upgrade"), "websocket") {
		http.Error(w, "websocket upgrade required", http.StatusBadRequest)
		return
	}
	if !singleHeader(r.Header.Values("Sec-WebSocket-Version"), "13") {
		w.Header().Set("Sec-WebSocket-Version", "13")
		http.Error(w, "websocket version required", http.StatusUpgradeRequired)
		return
	}
	keys := r.Header.Values("Sec-WebSocket-Key")
	if len(keys) != 1 {
		http.Error(w, "invalid websocket key", http.StatusBadRequest)
		return
	}
	key, err := base64.StdEncoding.Strict().DecodeString(keys[0])
	if err != nil || len(key) != 16 || base64.StdEncoding.EncodeToString(key) != keys[0] {
		http.Error(w, "invalid websocket key", http.StatusBadRequest)
		return
	}
	// Include reservations in both counts before hijacking, even while
	// another handshake has yet to register its socket for shutdown.
	s.mu.Lock()
	if s.closed || s.wsPending >= maxPendingWS || s.wsTotal >= maxTotalWS {
		s.mu.Unlock()
		http.Error(w, "websocket capacity reached", http.StatusTooManyRequests)
		return
	}
	s.wsTotal++
	s.wsPending++
	s.mu.Unlock()
	pending := true
	defer func() {
		s.mu.Lock()
		s.wsTotal--
		if pending {
			s.wsPending--
		}
		s.mu.Unlock()
	}()

	conn, stream, err := http.NewResponseController(w).Hijack()
	if err != nil {
		http.Error(w, "websocket upgrade unavailable", http.StatusInternalServerError)
		return
	}
	defer conn.Close()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.sockets[conn] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.sockets, conn)
		s.mu.Unlock()
	}()

	accept := sha1.Sum([]byte(keys[0] + websocketGUID))
	_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	_, err = fmt.Fprintf(stream, "HTTP/1.1 101 Switching Protocols\r\n"+
		"Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		base64.StdEncoding.EncodeToString(accept[:]))
	if err != nil || stream.Flush() != nil {
		return
	}

	ws := &socket{conn: conn, stream: stream}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	payload, err := ws.readMessage(1024, true)
	if err != nil {
		ws.closeForError(err, 1008)
		return
	}
	if !s.authenticate(payload) {
		ws.closeForError(closeCode(1008), 1008)
		return
	}
	s.mu.Lock()
	s.wsPending--
	pending = false
	s.mu.Unlock()
	ws.idle = wsIdle
	s.subscribe(r.Context(), ws)
}

func singleHeader(values []string, value string) bool {
	return len(values) == 1 && values[0] == value
}

func hasHeaderToken(values []string, token string) bool {
	for _, value := range values {
		for field := range strings.SplitSeq(value, ",") {
			if strings.EqualFold(strings.TrimSpace(field), token) {
				return true
			}
		}
	}
	return false
}

func (s *Server) authenticate(payload []byte) bool {
	var request map[string]string
	return ipc.UniqueKeys(payload) && json.Unmarshal(payload, &request) == nil && len(request) == 2 &&
		request["type"] == "auth" && s.matchesToken(request["token"])
}

func (s *Server) subscribe(ctx context.Context, ws *socket) {
	if ws.idle <= 0 {
		ws.idle = wsIdle
	}
	if ws.conn.SetReadDeadline(time.Now().Add(ws.idle)) != nil {
		return
	}
	ticker := time.NewTicker(ws.idle / 3)
	defer ticker.Stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	outgoing := ipc.NewOutbox(64)
	session := s.newSession(outgoing.Enqueue)
	defer session.Close()
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		for {
			payload, err := ws.readMessage(ipc.MaxFrameBytes, false)
			if err != nil {
				ws.closeForError(err, 0)
				return
			}
			request, err := ipc.DecodeRequest(payload)
			if err != nil || request.Op != "subscribe" {
				ws.closeForError(closeCode(1008), 1008)
				return
			}
			if !outgoing.WaitRoom(ctx) {
				return
			}
			session.Handle(ctx, request)
		}
	}()
	defer func() {
		cancel()
		_ = ws.conn.Close()
		<-readerDone
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-outgoing.Failed():
			ws.closeForError(closeCode(1011), 1011)
			return
		case <-ticker.C:
			if ws.writeFrame(wsPing, nil) != nil {
				return
			}
		case <-readerDone:
			return
		case <-outgoing.Ready():
			envelope, ok := outgoing.Pop()
			if !ok {
				return
			}
			payload, err := ipc.EncodeEnvelope(envelope)
			if err != nil {
				ws.closeForError(closeCode(1011), 1011)
				return
			}
			if ws.writeFrame(wsText, payload) != nil {
				return
			}
		}
	}
}

func (ws *socket) closeForError(err error, fallback closeCode) {
	var code closeCode
	if !errors.As(err, &code) {
		code = fallback
	}
	if code != 0 {
		var payload [2]byte
		binary.BigEndian.PutUint16(payload[:], uint16(code))
		_ = ws.writeFrame(wsClose, payload[:])
	}
}

func (ws *socket) readMessage(limit int, authenticating bool) ([]byte, error) {
	var text []byte
	fragmented := false
	for {
		opcode, final, payload, err := ws.readFrame(limit)
		if err != nil {
			return nil, err
		}
		if !authenticating && ws.idle > 0 && (opcode == wsPong || final && (opcode == wsText || opcode == wsContinuation)) {
			if err := ws.conn.SetReadDeadline(time.Now().Add(ws.idle)); err != nil {
				return nil, err
			}
		}
		switch opcode {
		case wsClose:
			if len(payload) == 1 || (len(payload) >= 2 && !validCloseCode(binary.BigEndian.Uint16(payload))) {
				return nil, closeCode(1002)
			}
			if len(payload) >= 2 && !utf8.Valid(payload[2:]) {
				return nil, closeCode(1007)
			}
			_ = ws.writeFrame(wsClose, payload)
			return nil, closeCode(0)
		case wsPing, wsPong:
			if authenticating && !fragmented {
				return nil, closeCode(1008)
			}
			if opcode == wsPing {
				if err := ws.writeFrame(wsPong, payload); err != nil {
					return nil, err
				}
			}
			continue
		case wsText:
			if fragmented {
				return nil, closeCode(1002)
			}
		case wsContinuation:
			if !fragmented {
				return nil, closeCode(1002)
			}
		case wsBinary:
			return nil, closeCode(1003)
		default:
			return nil, closeCode(1002)
		}
		if len(payload) > limit-len(text) {
			return nil, closeCode(1009)
		}
		if !fragmented && final {
			text = payload
		} else {
			text = append(text, payload...)
		}
		if final {
			if !utf8.Valid(text) {
				return nil, closeCode(1007)
			}
			return text, nil
		}
		fragmented = true
	}
}

func validCloseCode(code uint16) bool {
	switch code {
	case 1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014:
		return true
	default:
		return code >= 3000 && code <= 4999
	}
}

func (ws *socket) readFrame(limit int) (opcode byte, final bool, payload []byte, err error) {
	var header [8]byte
	if _, err := io.ReadFull(ws.stream, header[:2]); err != nil {
		return 0, false, nil, err
	}
	opcode, final = header[0]&0x0f, header[0]&0x80 != 0
	size := uint64(header[1] & 0x7f)
	if header[0]&0x70 != 0 || header[1]&0x80 == 0 || (opcode >= 8 && (!final || size > 125)) {
		return 0, false, nil, closeCode(1002)
	}
	switch size {
	case 126:
		if _, err := io.ReadFull(ws.stream, header[:2]); err != nil {
			return 0, false, nil, err
		}
		size = uint64(binary.BigEndian.Uint16(header[:2]))
		if size < 126 {
			return 0, false, nil, closeCode(1002)
		}
	case 127:
		if _, err := io.ReadFull(ws.stream, header[:8]); err != nil {
			return 0, false, nil, err
		}
		size = binary.BigEndian.Uint64(header[:8])
		if size <= 65535 || size>>63 != 0 {
			return 0, false, nil, closeCode(1002)
		}
	}
	if size > uint64(limit) {
		return 0, false, nil, closeCode(1009)
	}
	var mask [4]byte
	if _, err := io.ReadFull(ws.stream, mask[:]); err != nil {
		return 0, false, nil, err
	}
	payload = make([]byte, int(size))
	if _, err := io.ReadFull(ws.stream, payload); err != nil {
		return 0, false, nil, err
	}
	for index := range payload {
		payload[index] ^= mask[index%len(mask)]
	}
	return opcode, final, payload, nil
}

func (ws *socket) writeFrame(opcode byte, payload []byte) error {
	ws.writeMu.Lock()
	defer ws.writeMu.Unlock()
	if ws.closed {
		return net.ErrClosed
	}
	ws.closed = opcode == wsClose
	timeout := ws.writeTimeout
	if timeout == 0 {
		timeout = 3 * time.Second
	}
	if err := ws.conn.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	var header [10]byte
	header[0] = opcode | 0x80
	size := 2
	switch {
	case len(payload) <= 125:
		header[1] = byte(len(payload))
	case len(payload) <= 65535:
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:4], uint16(len(payload)))
		size = 4
	default:
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:], uint64(len(payload)))
		size = 10
	}
	if _, err := ws.stream.Write(header[:size]); err != nil {
		return err
	}
	if _, err := ws.stream.Write(payload); err != nil {
		return err
	}
	return ws.stream.Flush()
}
