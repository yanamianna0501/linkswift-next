package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/queue"
)

type blockingInput struct{ started, release chan struct{} }

func (b blockingInput) Read([]byte) (int, error) { close(b.started); <-b.release; return 0, io.EOF }
func (b blockingInput) Close() error             { <-b.release; return nil }

type sink struct{ io.Writer }

func (sink) Close() error { return nil }

func TestShutdownWithInheritedBlockingInput(t *testing.T) {
	e, err := queue.Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	in := blockingInput{make(chan struct{}), make(chan struct{})}
	defer close(in.release)
	done := make(chan int, 1)
	go func() { done <- native(ctx, in, sink{io.Discard}, &host{engine: e}) }()
	<-in.started
	cancel()
	select {
	case status := <-done:
		if status != 0 {
			t.Fatal(status)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown waited on stdin")
	}
}

func TestNativeOutputFailure(t *testing.T) {
	for _, mode := range []string{"write", "drain", "encode"} {
		t.Run(mode, func(t *testing.T) {
			e, err := queue.Open(t.TempDir(), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			h := &host{engine: e, picker: testPicker(func(context.Context, string, string) (string, error) {
				return "", errors.New(strings.Repeat("x", ipc.MaxFrameBytes))
			})}
			request := ipc.Request{ID: pickerRequestID, V: 1, Op: "get", JobID: pickerRequestID}
			if mode == "encode" {
				request.Op = "pick_directory"
				request.JobID = ""
			}
			payload, err := ipc.EncodeEnvelope(request)
			if err != nil {
				t.Fatal(err)
			}
			var input bytes.Buffer
			if err := ipc.WriteFrame(&input, payload); err != nil {
				t.Fatal(err)
			}
			reader, writer := io.Pipe()
			defer reader.Close()
			if mode == "write" {
				reader.Close()
			}
			var output io.WriteCloser = writer
			if mode == "encode" {
				output = sink{io.Discard}
			}
			done := make(chan int, 1)
			go func() {
				done <- native(t.Context(), io.NopCloser(&input), output, h)
			}()
			timeout := time.Second
			if mode == "drain" {
				timeout = 3 * time.Second
			}
			select {
			case status := <-done:
				if status != 1 {
					t.Fatal(status)
				}
			case <-time.After(timeout):
				t.Fatal("failed to terminate on output failure")
			}
		})
	}
}

func TestSlowNativeWriterCoalescesProgressAndDrains(t *testing.T) {
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	out := ipc.NewOutbox(128)
	done := make(chan error, 1)
	go func() { done <- writeNative(t.Context(), writer, out); writer.Close() }()
	timeout := time.AfterFunc(5*time.Second, func() { reader.Close() })
	defer timeout.Stop()
	s := ipc.Snapshot{JobID: pickerRequestID, Phase: "queued", Mode: "range"}
	reply := ipc.Reply{V: 1, ID: pickerRequestID, OK: true, Snapshot: &s}
	out.Enqueue(reply)
	event := func(seq ipc.UInt, phase string) {
		snapshot := s
		snapshot.Seq, snapshot.Phase = seq, phase
		out.Enqueue(ipc.Event{V: 1, Event: "progress", Snapshot: snapshot})
	}
	event(1, "probing")
	event(2, "downloading")
	for seq := ipc.UInt(3); seq <= 10002; seq++ {
		event(seq, "downloading")
		if seq == 5000 {
			barrier := s
			barrier.Seq, barrier.Phase = seq, "downloading"
			out.Enqueue(ipc.Reply{V: 1, ID: pickerRequestID, OK: true, Snapshot: &barrier})
		}
	}
	event(10003, "verifying")
	event(10004, "completed")
	out.Close()
	// The pipe has not been read yet. Only the newest replaceable update
	// can follow the second subscription barrier.
	for i, seq := range []ipc.UInt{0, 1, 2, 5000, 10002, 10003, 10004} {
		body, err := ipc.ReadFrame(reader)
		if err != nil {
			t.Fatal(err)
		}
		v, err := ipc.DecodeEnvelope(body)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 || i == 3 {
			if r, ok := v.(ipc.Reply); !ok || r.Snapshot.Seq != seq {
				t.Fatal(v)
			}
		} else if ev, ok := v.(ipc.Event); !ok || ev.Snapshot.Seq != seq {
			t.Fatal(v)
		}
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("writer did not drain and exit")
	}
}

func TestNativeThrottlesReliableBurst(t *testing.T) {
	e, err := queue.Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	frame, err := ipc.EncodeFrame(ipc.Request{V: 1, Op: "get", ID: pickerRequestID, JobID: pickerRequestID})
	if err != nil {
		t.Fatal(err)
	}
	const count = 300
	input := io.NopCloser(bytes.NewReader(bytes.Repeat(frame, count)))
	reader, writer := io.Pipe()
	defer reader.Close()
	done := make(chan int, 1)
	go func() { done <- native(t.Context(), input, writer, &host{engine: e}) }()
	time.Sleep(50 * time.Millisecond)
	for i := range count {
		body, err := ipc.ReadFrame(reader)
		if err != nil {
			t.Fatal(i, err)
		}
		v, err := ipc.DecodeEnvelope(body)
		if err != nil || v.(ipc.Reply).Error != "NOT_FOUND" {
			t.Fatal(i, err, v)
		}
	}
	select {
	case status := <-done:
		if status != 0 {
			t.Fatal(status)
		}
	case <-time.After(time.Second):
		t.Fatal("session did not exit")
	}
}

func TestCancelNativeWhileBackpressured(t *testing.T) {
	testBackpressuredShutdown(t, false)
}

func TestNativeEOFWhileBackpressured(t *testing.T) {
	testBackpressuredShutdown(t, true)
}

func testBackpressuredShutdown(t *testing.T, eof bool) {
	t.Helper()
	e, err := queue.Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	frame, err := ipc.EncodeFrame(ipc.Request{V: 1, Op: "get", ID: pickerRequestID, JobID: pickerRequestID})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	in, feed := io.Pipe()
	defer feed.Close()
	reader, out := io.Pipe()
	defer reader.Close()
	done := make(chan int, 1)
	go func() { done <- native(ctx, in, out, &host{engine: e}) }()
	// One frame is blocked in Write, 128 are queued, and one waits for room.
	sent := make(chan error, 1)
	go func() { _, err := feed.Write(bytes.Repeat(frame, 130)); sent <- err }()
	select {
	case err := <-sent:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("failed to fill outbox")
	}
	timeout, want := time.Second, 0
	if eof {
		if err := feed.Close(); err != nil {
			t.Fatal(err)
		}
		// The undrained writer must hit the bounded finish timeout.
		timeout, want = 3*time.Second, 1
	} else {
		cancel()
	}
	select {
	case status := <-done:
		if status != want {
			t.Fatal(status)
		}
	case <-time.After(timeout):
		t.Fatal("blocked admission did not exit")
	}
	// Closing the input must release the frame reader, too.
	if _, err := feed.Write(bytes.Repeat(frame, 2)); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatal(err)
	}
}
