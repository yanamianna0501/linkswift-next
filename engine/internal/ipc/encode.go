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
	// Match encodeFrame in TypeScript. U+2028 and U+2029 still cost six bytes each.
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
	if (r.Config != nil) != (r.Op == "set_config") || r.Op != "set_priority" && r.Priority != "" {
		return false
	}
	if !needsJobID(r.Op) {
		if r.JobID != "" {
			return false
		}
	} else if !uuidPattern.MatchString(r.JobID) {
		return false
	}
	switch r.Op {
	case "submit":
		s := r.Spec
		if !s.ValidOptions() || !utf8.ValidString(s.FileID) || !utf8.ValidString(s.FileName) || !uuidPattern.MatchString(s.JobID) || !slices.Contains(providers, s.Provider) ||
			!validPaths(s.SaveDir, s.RelativePath) || s.ExpectedSHA256 != nil && !ValidDigest(*s.ExpectedSHA256) {
			return false
		}
		return validSource(*r.Source)
	case "resume":
		return validSource(*r.Source)
	case "set_config":
		return r.Config.Valid()
	case "set_priority":
		return r.Priority.Valid()
	case "get", "pause", "cancel", "subscribe", "get_info", "get_config", "pause_all", "clear_history", "reveal_in_folder":
		return true
	case "chunks":
		return validCount(r.From) && r.Limit >= 1 && r.Limit <= 256
	case "pick_directory":
		return (r.InitialDir == nil || utf8.ValidString(*r.InitialDir) && !strings.ContainsRune(*r.InitialDir, 0)) && (r.Title == nil || utf8.ValidString(*r.Title) && !strings.ContainsRune(*r.Title, 0))
	}
	return false
}

func validSource(s Source) bool {
	if !ValidMirrors(s.Mirrors) || !validSourceURL(s.URL) || s.Headers == nil || s.Cookies == nil || len(s.Headers) > len(allowedHeaderNames) {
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
	return validOptions(s.Priority, s.ConflictPolicy, s.VerifiedHash) && uuidPattern.MatchString(s.JobID) && validPaths(s.SaveDir, s.RelativePath) &&
		slices.Contains(phases, s.Phase) && slices.Contains(modes, s.Mode) &&
		s.BytesPerSecond >= 0 && (s.ETASeconds == nil || *s.ETASeconds >= 0) &&
		(s.SHA256 == nil || ValidDigest(*s.SHA256)) && (s.Error == nil || slices.Contains(errorCodes, *s.Error)) &&
		validCount(c.Pending) && validCount(c.InFlight) && validCount(c.Committed)
}

func validReply(r Reply) bool {
	if r.V != Version || !uuidPattern.MatchString(r.ID) {
		return false
	}
	kinds := 0
	for _, present := range []bool{r.Snapshot != nil, r.Chunks != nil, r.Directory != nil, r.Config != nil, r.Info != nil, r.Revealed != nil, r.Affected != nil, r.Cleared != nil, !r.OK} {
		if present {
			kinds++
		}
	}
	if kinds != 1 || r.Next != nil && r.Chunks == nil {
		return false
	}
	if !r.OK {
		return utf8.ValidString(r.Message) && slices.Contains(errorCodes, r.Error)
	}
	if r.Error != "" || r.Message != "" {
		return false
	}
	switch {
	case r.Config != nil:
		return r.Config.Valid()
	case r.Info != nil:
		return r.Info.valid()
	case r.Revealed != nil:
		return utf8.ValidString(*r.Revealed)
	case r.Affected != nil:
		return validCount(*r.Affected)
	case r.Cleared != nil:
		return validCount(*r.Cleared)
	case r.Snapshot != nil:
		return validSnapshot(*r.Snapshot)
	case r.Directory != nil:
		d := r.Directory
		return d.Cancelled == (d.Path == nil) && (d.Path == nil || ValidSaveDir(*d.Path))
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
		V          int                `json:"v"`
		ID         string             `json:"id"`
		Op         string             `json:"op"`
		JobID      string             `json:"jobId,omitempty"`
		Spec       *Spec              `json:"spec,omitempty"`
		Source     *Source            `json:"source,omitempty"`
		AfterSeq   *UInt              `json:"afterSeq,omitempty"`
		From       *int64             `json:"from,omitempty"`
		Limit      *int               `json:"limit,omitempty"`
		InitialDir *string            `json:"initialDir,omitempty"`
		Title      *string            `json:"title,omitempty"`
		Config     *EngineConfigPatch `json:"config,omitempty"`
		Priority   JobPriority        `json:"priority,omitempty"`
	}{
		V: value.V, ID: value.ID, Op: value.Op, JobID: value.JobID, Spec: value.Spec, Source: value.Source,
		InitialDir: value.InitialDir, Title: value.Title, Config: value.Config, Priority: value.Priority,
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
		V        int           `json:"v"`
		ID       string        `json:"id"`
		OK       bool          `json:"ok"`
		Snapshot *Snapshot     `json:"snapshot,omitempty"`
		Chunks   *[]Chunk      `json:"chunks,omitempty"`
		Next     **int64       `json:"next,omitempty"`
		Error    string        `json:"error,omitempty"`
		Message  string        `json:"message,omitempty"`
		Config   *EngineConfig `json:"config,omitempty"`
		Info     *EngineInfo   `json:"info,omitempty"`
		Revealed bool          `json:"revealed,omitempty"`
		Path     *string       `json:"path,omitempty"`
		Affected *int64        `json:"affected,omitempty"`
		Cleared  *int64        `json:"cleared,omitempty"`
	}{
		V: value.V, ID: value.ID, OK: value.OK, Snapshot: value.Snapshot, Error: value.Error,
		Message: value.Message,
		Config:  value.Config, Info: value.Info, Revealed: value.Revealed != nil, Path: value.Revealed, Affected: value.Affected, Cleared: value.Cleared,
	}
	if value.Directory != nil {
		return struct {
			V  int    `json:"v"`
			ID string `json:"id"`
			OK bool   `json:"ok"`
			*DirectorySelection
		}{value.V, value.ID, value.OK, value.Directory}
	}
	if value.Chunks != nil {
		wire.Chunks = &value.Chunks
	}
	if value.Chunks != nil || value.Next != nil {
		wire.Next = &value.Next
	}
	return wire
}

// ValidFor checks the correlation and payload shape of an RPC response.
func (r Reply) ValidFor(req Request) bool {
	if r.ID != req.ID || !validReply(r) {
		return false
	}
	if !r.OK {
		return true
	}
	switch req.Op {
	case "get_info":
		return r.Info != nil
	case "get_config", "set_config":
		return r.Config != nil
	case "pause_all":
		return r.Affected != nil
	case "clear_history":
		return r.Cleared != nil
	case "reveal_in_folder":
		return r.Revealed != nil
	case "pick_directory":
		return r.Directory != nil
	case "chunks":
		return r.ValidPage(req.From, req.Limit)
	case "submit":
		return req.Spec != nil && r.Snapshot != nil && r.Snapshot.JobID == req.Spec.JobID
	case "get", "subscribe", "pause", "resume", "cancel", "set_priority":
		return r.Snapshot != nil && r.Snapshot.JobID == req.JobID
	}
	return false
}
