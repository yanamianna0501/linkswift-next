package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/httpdbg"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/queue"
	"github.com/linkswift/linkswift-next/engine/internal/testnet"
)

const pickerRequestID = "12345678-0000-4000-8000-123456789abc"

type testPicker func(ctx context.Context, initialDir, title string) (string, error)

func (p testPicker) Pick(ctx context.Context, initialDir, title string) (string, error) {
	return p(ctx, initialDir, title)
}

func TestPickDirectoryTransports(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, transport := range []struct {
		name    string
		connect func(*testing.T, *host) func(ipc.Request) ipc.Reply
	}{{"native", nativeRequests}, {"debug-http", debugRequests}} {
		t.Run(transport.name, func(t *testing.T) {
			for _, tc := range []struct {
				name, initial, wantInitial, picked, wantPath string
				err                                          error
			}{
				{name: "selected", initial: dir, wantInitial: dir, picked: dir + string(os.PathSeparator), wantPath: dir},
				{name: "cancelled", initial: dir, wantInitial: dir},
				{name: "missing default", initial: filepath.Join(dir, "missing"), picked: dir, wantPath: dir},
				{name: "file as default", initial: file},
				{name: "picker error", err: errors.New("folder dialog unavailable")},
			} {
				t.Run(tc.name, func(t *testing.T) {
					engine, err := queue.Open(t.TempDir(), t.TempDir())
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { _ = engine.Close() })
					title := `-e "quoted" $(literal)`
					h := &host{engine: engine, picker: testPicker(func(_ context.Context, gotDir, gotTitle string) (string, error) {
						if gotDir != tc.wantInitial || gotTitle != title {
							t.Errorf("picker arguments = %q, %q", gotDir, gotTitle)
						}
						return tc.picked, tc.err
					})}
					send := transport.connect(t, h)
					reply := send(ipc.Request{V: 1, ID: pickerRequestID, Op: "pick_directory", InitialDir: &tc.initial, Title: &title})
					if reply.ID != pickerRequestID {
						t.Fatalf("reply ID = %q", reply.ID)
					}
					switch {
					case tc.err != nil:
						if reply.OK || reply.Error != "IO" || reply.Message != tc.err.Error() || reply.Directory != nil {
							t.Fatalf("unexpected error reply: %+v", reply)
						}
					case tc.wantPath == "":
						if !reply.OK || reply.Directory == nil || !reply.Directory.Cancelled || reply.Directory.Path != nil {
							t.Fatalf("unexpected cancellation reply: %+v", reply)
						}
					default:
						if !reply.OK || reply.Directory == nil || reply.Directory.Cancelled ||
							reply.Directory.Path == nil || *reply.Directory.Path != tc.wantPath {
							t.Fatalf("unexpected selection reply: %+v", reply)
						}
					}
				})
			}
		})
	}
}

func nativeRequests(t *testing.T, h *host) func(ipc.Request) ipc.Reply {
	t.Helper()
	input, sender, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	reader, output, err := os.Pipe()
	if err != nil {
		input.Close()
		sender.Close()
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() { done <- native(context.Background(), input, output, h) }()
	t.Cleanup(func() {
		sender.Close()
		reader.Close()
		select {
		case status := <-done:
			if status != 0 {
				t.Errorf("native exit = %d", status)
			}
		case <-time.After(3 * time.Second):
			t.Error("native host did not exit")
		}
	})
	return func(req ipc.Request) ipc.Reply {
		t.Helper()
		body, err := ipc.EncodeEnvelope(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = reader.SetReadDeadline(time.Now().Add(3 * time.Second))
		if err := ipc.WriteFrame(sender, body); err != nil {
			t.Fatal(err)
		}
		body, err = ipc.ReadFrame(reader)
		if err != nil {
			t.Fatal(err)
		}
		return decodeReply(t, body)
	}
}

func debugRequests(t *testing.T, h *host) func(ipc.Request) ipc.Reply {
	t.Helper()
	const origin = "https://debug.example"
	var network testnet.Network
	server, err := httpdbg.NewServer(network.Listen(t), []string{origin}, h.newSession)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- server.Serve() }()
	client := network.Client()
	client.Timeout = 3 * time.Second
	t.Cleanup(func() {
		client.CloseIdleConnections()
		_ = server.Close()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return func(req ipc.Request) ipc.Reply {
		t.Helper()
		body, err := ipc.EncodeEnvelope(req)
		if err != nil {
			t.Fatal(err)
		}
		request, err := http.NewRequest(http.MethodPost, "http://"+server.Addr()+"/v1/rpc", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Origin", origin)
		request.Header.Set("Authorization", "Bearer "+server.Token())
		request.Header.Set("Content-Type", "application/json")
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err = io.ReadAll(response.Body)
		if err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("debug status = %d, response = %q, error = %v", response.StatusCode, body, err)
		}
		return decodeReply(t, body)
	}
}

func decodeReply(t *testing.T, body []byte) ipc.Reply {
	t.Helper()
	decoded, err := ipc.DecodeEnvelope(body)
	reply, ok := decoded.(ipc.Reply)
	if err != nil || !ok {
		t.Fatalf("invalid reply %q: %v", body, err)
	}
	return reply
}

func TestEngineCommandsBothTransports(t *testing.T) {
	for _, connect := range []func(*testing.T, *host) func(ipc.Request) ipc.Reply{nativeRequests, debugRequests} {
		e, err := queue.OpenVersion(t.Context(), t.TempDir(), t.TempDir(), "test-build")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { e.Close() })
		send := connect(t, &host{engine: e})
		for _, op := range []string{"get_info", "get_config", "set_config", "pause_all", "clear_history", "set_priority", "reveal_in_folder"} {
			req := ipc.Request{V: 1, ID: pickerRequestID, Op: op}
			switch op {
			case "set_config":
				rate := ipc.UInt(777)
				req.Config = &ipc.EngineConfigPatch{MaxBytesPerSec: &rate}
			case "set_priority":
				req.Priority = ipc.High
				req.JobID = pickerRequestID
			case "reveal_in_folder":
				req.JobID = pickerRequestID
			}
			r := send(req)
			if !r.ValidFor(req) || req.JobID != "" && r.Error != "NOT_FOUND" || req.JobID == "" && !r.OK {
				t.Fatal(op, r)
			}
			if op == "get_info" && (r.Info.EngineVersion != "test-build" || r.Info.Platform == "" || r.Info.Arch == "" || len(r.Info.Capabilities) == 0 || r.Info.Config.ConcurrencyPreset != ipc.Balanced) {
				t.Fatal(r.Info)
			}
			if op == "set_config" && r.Config.MaxBytesPerSec != 777 {
				t.Fatal(r.Config)
			}
		}
	}
}
