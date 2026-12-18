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
	"github.com/linkswift/linkswift-next/engine/internal/policy"
	"github.com/linkswift/linkswift-next/engine/internal/queue"
)

// Version can be overridden at build time with -ldflags "-X main.Version=...".
var Version = "0.1.2"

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
	version := flags.Bool("version", false, "print engine version and exit")
	var proxy *string
	flags.Func("proxy", "direct (empty), system, or HTTP(S)/SOCKS5 proxy URL", func(value string) error {
		if !ipc.ValidProxyURL(value) {
			return ipc.ErrInvalidEnvelope
		}
		proxy = &value
		return nil
	})
	var access policy.Access
	flags.BoolVar(&access.AllowLoopback, "allow-loopback", false, "allow loopback download targets (local MockDrive)")
	flags.BoolVar(&access.AllowPrivateNetwork, "allow-private-network", false, "allow private and CGNAT download targets")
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
	if *version {
		fmt.Fprintln(os.Stdout, Version)
		return 0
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
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	engine, err := queue.OpenWithAccess(ctx, *state, *download, Version, access)
	if err != nil {
		fmt.Fprintln(os.Stderr, "linkswift: could not open engine state")
		return 1
	}
	defer engine.Close()
	if proxy != nil {
		if _, err := engine.SetConfig(ipc.EngineConfigPatch{ProxyURL: proxy}); err != nil {
			fmt.Fprintln(os.Stderr, "linkswift: could not configure proxy")
			return 1
		}
	}
	host := &host{engine: engine, picker: picker.System{}}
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
	out := ipc.NewOutbox(128)
	go func() {
		select {
		case <-ctx.Done():
		case <-out.Failed():
			cancel(errors.New("native output overflow"))
		}
	}()
	finished := make(chan struct{})
	type frame struct {
		body []byte
		err  error
	}
	frames := make(chan frame)
	admission, stopAdmission := context.WithCancel(ctx)
	defer stopAdmission()
	go func() {
		for {
			body, err := ipc.ReadFrame(input)
			if err != nil {
				// The receiver may be waiting for output space before reading EOF.
				stopAdmission()
			}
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
		if err := writeNative(ctx, output, out); err != nil {
			cancel(err)
		}
	}()
	send := out.Enqueue
	session := host.newSession(send)
	finish := func(status int) int {
		stopPicking()
		picking.Wait()
		session.Close()
		out.Close()
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		select {
		case <-finished:
		case <-ctx.Done():
		case <-timer.C:
			cancel(errors.New("native output drain timeout"))
		}
		// A drained writer can finish before the overflow watcher runs.
		select {
		case <-out.Failed():
			fmt.Fprintln(os.Stderr, "linkswift: native output overflow")
			return 1
		default:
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
		// A full reliable queue throttles request intake, never event producers.
		// Bound stalls even when another unread frame hides EOF. On observed
		// EOF admit the one already received request, then drain its reply.
		wait, stop := context.WithTimeout(admission, 2*time.Second)
		room := out.WaitRoom(wait)
		stop()
		if !room && admission.Err() == nil {
			cancel(errors.New("native output admission timeout"))
			return finish(1)
		}
		if ctx.Err() != nil {
			return finish(0)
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

func writeNative(ctx context.Context, output io.Writer, out *ipc.Outbox) error {
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-out.Ready():
			envelope, ok := out.Pop()
			if !ok {
				return nil
			}
			if err := ipc.WriteEnvelope(output, envelope); err != nil {
				return err
			}
		}
	}
}
