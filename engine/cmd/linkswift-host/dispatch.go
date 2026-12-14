package main

import (
	"context"
	"sync"

	"github.com/linkswift/linkswift-next/engine/internal/httpdbg"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/picker"
	"github.com/linkswift/linkswift-next/engine/internal/queue"
)

type host struct {
	engine *queue.Engine
	picker picker.Picker
	dialog sync.Mutex
}

type hostSession struct {
	*queue.Session
	host *host
	send func(ipc.Envelope)
}

func (h *host) newSession(send func(ipc.Envelope)) httpdbg.Session {
	return &hostSession{Session: h.engine.NewSession(send), host: h, send: send}
}

func (s *hostSession) Handle(ctx context.Context, request ipc.Request) {
	if request.Op == "pick_directory" {
		s.send(s.host.pickDirectory(ctx, request))
		return
	}
	s.Session.HandleContext(ctx, request)
}

func (h *host) pickDirectory(ctx context.Context, request ipc.Request) ipc.Reply {
	reply := ipc.Reply{V: ipc.Version, ID: request.ID}
	if !h.dialog.TryLock() {
		reply.Error, reply.Message = "CONFLICT", "a folder dialog is already open"
		return reply
	}
	defer h.dialog.Unlock()
	var initialDir, title string
	if request.InitialDir != nil {
		initialDir = *request.InitialDir
	}
	if request.Title != nil {
		title = *request.Title
	}
	path, err := picker.Select(ctx, h.picker, initialDir, title)
	if err != nil {
		reply.Error, reply.Message = "IO", err.Error()
		return reply
	}
	reply.OK = true
	reply.Directory = &ipc.DirectorySelection{Cancelled: path == ""}
	if path != "" {
		reply.Directory.Path = &path
	}
	return reply
}
