package ipc

import (
	"container/list"
	"context"
	"sync"
)

// Outbox has one consumer. Enqueue never waits for transport I/O: callers
// include the engine's subscription lock. Throttle new RPCs at admission,
// leaving room for already admitted replies and asynchronous state changes.
type Outbox struct {
	mu                          sync.Mutex
	failed                      chan struct{}
	byteLimit, bytes, hardLimit int
	order                       list.List
	limit                       int
	queue                       list.List
	latest                      map[string]*list.Element
	downloading                 map[string]bool
	ready, room                 chan struct{}
	closed                      bool
}

func NewOutbox(limit int) *Outbox {
	// The admission watermark is lower than the hard cap. A phase
	// boundary can freeze progress and enqueue transitions after admission.
	limit = max(1, limit)
	return &Outbox{
		limit: limit, hardLimit: 4 * limit, byteLimit: 8 * MaxFrameBytes,
		failed: make(chan struct{}), latest: make(map[string]*list.Element), downloading: make(map[string]bool),
		ready: make(chan struct{}, 1), room: make(chan struct{}, 1),
	}
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

type queued struct {
	value Envelope
	size  int
	order *list.Element
}

// Reserve a conservative upper bound without marshaling under engine
// locks. Six bytes cover any escaped JSON byte. The fixed allowance
// covers all bounded fields and punctuation of a valid v1 event/reply.
func messageSize(v Envelope) int {
	size := 1024
	var snap *Snapshot
	switch m := v.(type) {
	case Event:
		snap = &m.Snapshot
	case Reply:
		snap = m.Snapshot
		size += 192*len(m.Chunks) + 6*len(m.Message)
		if m.Directory != nil && m.Directory.Path != nil {
			size += 6 * len(*m.Directory.Path)
		}
	default:
		return MaxFrameBytes + prefixBytes
	}
	if snap != nil {
		size += 6 * (len(snap.SaveDir) + len(snap.RelativePath))
	}
	return size
}

func (o *Outbox) fail() {
	o.closed = true
	close(o.failed)
	signal(o.ready)
	signal(o.room)
}

// Failed is observed by the transport outside engine and outbox locks.
func (o *Outbox) Failed() <-chan struct{} { return o.failed }

func (o *Outbox) remove(entry *list.Element) Envelope {
	item := o.queue.Remove(entry).(*queued)
	o.bytes -= item.size
	if item.order != nil {
		delete(o.latest, item.value.(Event).Snapshot.JobID)
		o.order.Remove(item.order)
	}
	return item.value
}

func (o *Outbox) Enqueue(v Envelope) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed {
		return
	}
	switch p := v.(type) {
	case *Event:
		if p != nil {
			v = *p
		}
	case *Reply:
		if p != nil {
			v = *p
		}
	}
	item := &queued{value: v, size: messageSize(v)}
	var replaceable bool
	var id string
	if ev, ok := v.(Event); ok && ev.Event == "progress" {
		id = ev.Snapshot.JobID
		switch {
		case ev.Snapshot.Phase != "downloading":
			delete(o.downloading, id)
			// Frozen progress becomes reliable before this transition.
			if entry := o.latest[id]; entry != nil {
				// Both the frozen update and the phase change need space.
				if o.queue.Len()-len(o.latest)+2 > o.hardLimit {
					o.fail()
					return
				}
				old := entry.Value.(*queued)
				o.order.Remove(old.order)
				old.order = nil
				delete(o.latest, id)
			}
		case !o.downloading[id]:
			// Only active jobs need phase history. A peer that never sends
			// another transition cannot grow this auxiliary map indefinitely.
			if len(o.downloading) < o.hardLimit {
				o.downloading[id] = true
			}
		default:
			replaceable = true
			if entry := o.latest[id]; entry != nil {
				o.remove(entry)
			}
		}
	}
	for o.order.Len() > 0 && (replaceable && len(o.latest) >= o.limit || o.bytes+item.size > o.byteLimit) {
		o.remove(o.order.Front().Value.(*list.Element))
	}
	if replaceable && o.bytes+item.size > o.byteLimit {
		return
	}
	if !replaceable && (o.queue.Len()-len(o.latest) >= o.hardLimit || o.bytes+item.size > o.byteLimit) {
		o.fail()
		return
	}
	entry := o.queue.PushBack(item)
	o.bytes += item.size
	if replaceable {
		o.latest[id] = entry
		item.order = o.order.PushBack(entry)
	}
	signal(o.ready)
}

// WaitRoom runs outside engine locks. Replaceable progress never consumes
// the reliable FIFO budget, even when the reader stops draining output.
func (o *Outbox) WaitRoom(ctx context.Context) bool {
	for {
		o.mu.Lock()
		room, closed := o.queue.Len()-len(o.latest) < o.limit && o.bytes <= o.byteLimit-MaxFrameBytes-prefixBytes, o.closed
		o.mu.Unlock()
		if closed || ctx.Err() != nil {
			return false
		}
		if room {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-o.room:
		}
	}
}

func (o *Outbox) Ready() <-chan struct{} { return o.ready }

// Pop follows a Ready notification. False denotes a fully drained outbox.
func (o *Outbox) Pop() (Envelope, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	// A producer may have refreshed the same slot between Ready and Pop.
	select {
	case <-o.ready:
	default:
	}
	entry := o.queue.Front()
	if entry == nil {
		return nil, false
	}
	v := o.remove(entry)
	if o.queue.Len() != 0 || o.closed {
		signal(o.ready)
	}
	signal(o.room)
	return v, true
}

func (o *Outbox) Close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed = true
	signal(o.ready)
	signal(o.room)
}
