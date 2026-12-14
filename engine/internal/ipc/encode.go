package ipc

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"unicode/utf8"
)

// EncodeEnvelope validates the typed envelope and returns the JSON payload without a frame prefix.
func EncodeEnvelope(envelope Envelope) ([]byte, error) {
	return encodeInto(new(bytes.Buffer), envelope)
}

func encodeInto(buffer *bytes.Buffer, envelope Envelope) ([]byte, error) {
	start := buffer.Len()
	var wire any
	switch value := envelope.(type) {
	case Request:
		if validRequest(value) {
			wire = requestWire(value)
		}
	case *Request:
		if value != nil {
			return encodeInto(buffer, *value)
		}
	case Reply:
		if validReply(value) {
			wire = replyWire(value)
		}
	case *Reply:
		if value != nil {
			return encodeInto(buffer, *value)
		}
	case Event:
		if value.V == Version && value.Event == "progress" && validSnapshot(value.Snapshot) {
			wire = value
		}
	case *Event:
		if value != nil {
			return encodeInto(buffer, *value)
		}
	}
	if wire == nil {
		return nil, ErrInvalidEnvelope
	}
	encoder := json.NewEncoder(buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(wire); err != nil {
		return nil, ErrInvalidEnvelope
	}
	payload := bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
	if len(payload)-start > MaxFrameBytes {
		return nil, ErrInvalidFrame
	}
	return payload, nil
}

func validPaths(dir, relative string) bool {
	return (dir == "" || ValidSaveDir(dir)) && (relative == "" || ValidRelativePath(relative))
}

func validCount(n int64) bool { return n >= 0 && n <= maxSafeCount }

func validRequest(r Request) bool {
	if r.V != Version || !uuidPattern.MatchString(r.ID) ||
		(r.Spec != nil) != (r.Op == "submit") || (r.Source != nil) != (r.Op == "submit" || r.Op == "resume") ||
		r.Op != "pick_directory" && (r.InitialDir != nil || r.Title != nil) ||
		r.Op != "subscribe" && r.AfterSeq != 0 || r.Op != "chunks" && (r.From != 0 || r.Limit != 0) {
		return false
	}
	if r.Op == "submit" || r.Op == "pick_directory" {
		if r.JobID != "" {
			return false
		}
	} else if !uuidPattern.MatchString(r.JobID) {
		return false
	}
	switch r.Op {
	case "submit":
		s := r.Spec
		if !utf8.ValidString(s.FileID) || !utf8.ValidString(s.FileName) || !uuidPattern.MatchString(s.JobID) || !slices.Contains(providers, s.Provider) ||
			!validPaths(s.SaveDir, s.RelativePath) || s.ExpectedSHA256 != nil && !ValidDigest(*s.ExpectedSHA256) {
			return false
		}
		return validSource(*r.Source)
	case "resume":
		return validSource(*r.Source)
	case "get", "pause", "cancel", "subscribe":
		return true
	case "chunks":
		return validCount(r.From) && r.Limit >= 1 && r.Limit <= 256
	case "pick_directory":
		return (r.InitialDir == nil || utf8.ValidString(*r.InitialDir) && !strings.ContainsRune(*r.InitialDir, 0)) && (r.Title == nil || utf8.ValidString(*r.Title) && !strings.ContainsRune(*r.Title, 0))
	}
	return false
}

func validSource(s Source) bool {
	if !validSourceURL(s.URL) || s.Headers == nil || s.Cookies == nil || len(s.Headers) > len(allowedHeaderNames) {
		return false
	}
	seen := make(map[string]bool)
	for _, h := range s.Headers {
		if seen[h[0]] || !ValidHeader(h) {
			return false
		}
		seen[h[0]] = true
	}
	return s.cacheCookies()
}

// UInt.MarshalJSON checks signed bounds. The JSON encoder rejects non-finite
// floats, and the wire structs enforce exact field names and required fields.
func validSnapshot(s Snapshot) bool {
	c := s.ChunkCounts
	return uuidPattern.MatchString(s.JobID) && validPaths(s.SaveDir, s.RelativePath) &&
		slices.Contains(phases, s.Phase) && slices.Contains(modes, s.Mode) &&
		s.BytesPerSecond >= 0 && (s.ETASeconds == nil || *s.ETASeconds >= 0) &&
		(s.SHA256 == nil || ValidDigest(*s.SHA256)) && (s.Error == nil || slices.Contains(errorCodes, *s.Error)) &&
		validCount(c.Pending) && validCount(c.InFlight) && validCount(c.Committed)
}

func validReply(r Reply) bool {
	if r.V != Version || !uuidPattern.MatchString(r.ID) {
		return false
	}
	if !r.OK {
		return utf8.ValidString(r.Message) && slices.Contains(errorCodes, r.Error) && r.Directory == nil && r.Snapshot == nil && r.Chunks == nil && r.Next == nil
	}
	if r.Error != "" || r.Message != "" {
		return false
	}
	switch {
	case r.Snapshot != nil:
		return r.Directory == nil && r.Chunks == nil && r.Next == nil && validSnapshot(*r.Snapshot)
	case r.Directory != nil:
		d := r.Directory
		return r.Chunks == nil && r.Next == nil && d.Cancelled == (d.Path == nil) && (d.Path == nil || ValidSaveDir(*d.Path))
	case r.Chunks != nil:
		return r.ValidPage(0, 256)
	}
	return false
}

// ValidPage also checks the request bounds when the correlated RPC is known.
func (r Reply) ValidPage(from int64, limit int) bool {
	if r.Chunks == nil || !validCount(from) || limit < 1 || limit > 256 || len(r.Chunks) > limit {
		return false
	}
	prev := from - 1
	for _, c := range r.Chunks {
		if c.Index <= prev || !validCount(c.Index) || c.Start < 0 || c.Start > c.End || !validCount(c.Attempts) || !slices.Contains(chunkStates, c.State) {
			return false
		}
		prev = c.Index
	}
	return r.Next == nil || len(r.Chunks) > 0 && validCount(*r.Next) && *r.Next > prev
}

func requestWire(value Request) any {
	wire := struct {
		V          int     `json:"v"`
		ID         string  `json:"id"`
		Op         string  `json:"op"`
		JobID      string  `json:"jobId,omitempty"`
		Spec       *Spec   `json:"spec,omitempty"`
		Source     *Source `json:"source,omitempty"`
		AfterSeq   *UInt   `json:"afterSeq,omitempty"`
		From       *int64  `json:"from,omitempty"`
		Limit      *int    `json:"limit,omitempty"`
		InitialDir *string `json:"initialDir,omitempty"`
		Title      *string `json:"title,omitempty"`
	}{
		V: value.V, ID: value.ID, Op: value.Op, JobID: value.JobID, Spec: value.Spec, Source: value.Source,
		InitialDir: value.InitialDir, Title: value.Title,
	}
	if value.Op == "subscribe" || value.AfterSeq != 0 {
		wire.AfterSeq = &value.AfterSeq
	}
	if value.Op == "chunks" || value.From != 0 {
		wire.From = &value.From
	}
	if value.Op == "chunks" || value.Limit != 0 {
		wire.Limit = &value.Limit
	}
	return wire
}

func replyWire(value Reply) any {
	wire := struct {
		V        int       `json:"v"`
		ID       string    `json:"id"`
		OK       bool      `json:"ok"`
		Snapshot *Snapshot `json:"snapshot,omitempty"`
		Chunks   *[]Chunk  `json:"chunks,omitempty"`
		Next     **int64   `json:"next,omitempty"`
		Error    string    `json:"error,omitempty"`
		Message  string    `json:"message,omitempty"`
		*DirectorySelection
	}{
		V: value.V, ID: value.ID, OK: value.OK, Snapshot: value.Snapshot, Error: value.Error,
		DirectorySelection: value.Directory, Message: value.Message,
	}
	if value.Chunks != nil {
		wire.Chunks = &value.Chunks
	}
	if value.Chunks != nil || value.Next != nil {
		wire.Next = &value.Next
	}
	return wire
}
