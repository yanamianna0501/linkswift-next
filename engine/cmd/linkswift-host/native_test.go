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
	for _, mode := range []string{"write", "overflow", "drain", "encode"} {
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
			count := 1
			if mode == "overflow" {
				count = 132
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
				done <- native(t.Context(), io.NopCloser(bytes.NewReader(bytes.Repeat(input.Bytes(), count))), output, h)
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
