package ipc

import (
	"bytes"
	"encoding/json"
)

// EncodeEnvelope validates the typed envelope and returns the JSON payload without a frame prefix.
func EncodeEnvelope(envelope Envelope) ([]byte, error) {
	var wire any
	switch value := envelope.(type) {
	case Request:
		wire = requestWire(value)
	case *Request:
		if value == nil {
			return nil, ErrInvalidEnvelope
		}
		wire = requestWire(*value)
	case Reply:
		wire = replyWire(value)
	case *Reply:
		if value == nil {
			return nil, ErrInvalidEnvelope
		}
		wire = replyWire(*value)
	case Event:
		wire = value
	case *Event:
		if value == nil {
			return nil, ErrInvalidEnvelope
		}
		wire = value
	default:
		return nil, ErrInvalidEnvelope
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(wire); err != nil {
		return nil, ErrInvalidEnvelope
	}
	payload := bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
	if _, err := DecodeEnvelope(payload); err != nil {
		return nil, err
	}
	return payload, nil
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
