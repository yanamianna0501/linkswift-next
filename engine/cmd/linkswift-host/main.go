package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/httpdbg"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/picker"
	"github.com/linkswift/linkswift-next/engine/internal/queue"
)

type origins []string

func (o *origins) String() string { return fmt.Sprint([]string(*o)) }
func (o *origins) Set(value string) error {
	*o = append(*o, value)
	return nil
}

func main() {
	os.Exit(run())
}

func run() int {
	flags := flag.NewFlagSet("linkswift-host", flag.ContinueOnError)
	// Native Messaging can pass the caller's extension origin as a positional
	// argument. Browser registration controls which extensions can start us.
	var allow origins
	debug := flags.String("debug-http", "", "enable debug HTTP/WS on 127.0.0.1:port")
	flags.Var(&allow, "debug-origin", "allow a debug client Origin (repeatable)")
	state := flags.String("state-dir", "", "checkpoint directory")
	download := flags.String("download-dir", "", "completed download directory")
	flags.SetOutput(io.Discard) // Flag errors can contain caller-controlled text.
	if err := flags.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			flags.SetOutput(os.Stderr)
			flags.PrintDefaults()
			return 0
		}
		fmt.Fprintln(os.Stderr, "linkswift: invalid command line")
		return 2
	}
	if *state == "" {
		dir, err := os.UserCacheDir()
		if err != nil {
			fmt.Fprintln(os.Stderr, "linkswift: unavailable user cache directory")
			return 1
		}
		*state = filepath.Join(dir, "LinkSwift", "engine")
	}
	if *download == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			fmt.Fprintln(os.Stderr, "linkswift: unavailable user download directory")
			return 1
		}
		*download = filepath.Join(home, "Downloads")
	}
	engine, err := queue.Open(*state, *download)
	if err != nil {
		fmt.Fprintln(os.Stderr, "linkswift: could not open engine state")
		return 1
	}
	defer engine.Close()
	host := &host{engine: engine, picker: picker.System{}}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if *debug != "" {
		server, err := httpdbg.Listen(*debug, allow, host.newSession)
		if err != nil {
			fmt.Fprintln(os.Stderr, "linkswift: could not start debug listener")
			return 1
		}
		defer server.Close()
		fmt.Fprintf(os.Stderr, "linkswift: debug http=%s token=%s\n", server.Addr(), server.Token())
		go func() {
			<-ctx.Done()
			server.Close()
		}()
		if err := server.Serve(); err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "linkswift: debug listener stopped")
			return 1
		}
		return 0
	}
	return native(ctx, os.Stdin, os.Stdout, host)
}

func native(parent context.Context, input io.ReadCloser, output io.WriteCloser, host *host) int {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	// Closing an inherited blocking Unix descriptor may itself wait on I/O.
	// Neither the reader nor either Close is on the shutdown critical path.
	defer func() { go input.Close(); go output.Close() }()
	pickerCtx, stopPicking := context.WithCancel(ctx)
	defer stopPicking()
	var picking sync.WaitGroup
	out := make(chan ipc.Envelope, 128)
	finished := make(chan struct{})
	type frame struct {
		body []byte
		err  error
	}
	frames := make(chan frame)
	go func() {
		for {
			body, err := ipc.ReadFrame(input)
			select {
			case frames <- frame{body, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		defer close(finished)
		for {
			select {
			case <-ctx.Done():
				return
			case envelope, ok := <-out:
				if !ok {
					return
				}
				payload, err := ipc.EncodeEnvelope(envelope)
				if err == nil {
					err = ipc.WriteFrame(output, payload)
				}
				if err != nil {
					cancel(err)
					return
				}
			}
		}
	}()
	send := func(envelope ipc.Envelope) {
		select {
		case out <- envelope:
		default:
			cancel(errors.New("native output overflow"))
		}
	}
	session := host.newSession(send)
	finish := func(status int) int {
		stopPicking()
		picking.Wait()
		session.Close()
		close(out)
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		select {
		case <-finished:
		case <-ctx.Done():
		case <-timer.C:
			cancel(errors.New("native output drain timeout"))
		}
		if cause := context.Cause(ctx); cause != nil && cause != context.Cause(parent) {
			fmt.Fprintln(os.Stderr, "linkswift: native output failed")
			return 1
		}
		return status
	}
	for {
		var next frame
		select {
		case <-ctx.Done():
			return finish(0)
		case next = <-frames:
		}
		payload, err := next.body, next.err
		if errors.Is(err, io.EOF) || ctx.Err() != nil {
			return finish(0)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "linkswift: invalid native frame")
			return finish(1)
		}
		request, err := ipc.DecodeRequest(payload)
		if err != nil {
			if id := ipc.CorrelationID(payload); id != "" {
				send(ipc.Reply{V: 1, ID: id, Error: "INVALID"})
			}
			continue
		}
		if request.Op == "pick_directory" {
			picking.Add(1)
			go func() {
				defer picking.Done()
				session.Handle(pickerCtx, request)
			}()
		} else {
			session.Handle(ctx, request)
		}
	}
}
