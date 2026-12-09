package ipc

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

var ErrInvalidEnvelope = errors.New("invalid IPC envelope")

const maxSafeCount = 1<<53 - 1

var (
	uuidPattern        = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	digestPattern      = regexp.MustCompile(`^[0-9a-f]{64}$`)
	providers          = []string{"baidu", "aliyun", "mcloud", "tcloud", "xunlei", "guangya", "quark", "uc", "123pan", "mockdrive"}
	phases             = []string{"queued", "probing", "downloading", "paused", "needs_source", "verifying", "completed", "failed", "canceled"}
	modes              = []string{"unknown", "range", "stream"}
	chunkStates        = []string{"pending", "in_flight", "committed"}
	errorCodes         = []string{"INVALID", "DENIED", "NOT_FOUND", "CONFLICT", "AUTH_EXPIRED", "SOURCE_CHANGED", "RANGE_INVALID", "RETRY_EXHAUSTED", "IO", "HASH_MISMATCH"}
	allowedHeaderNames = []string{"user-agent", "referer", "authorization"}
	cookieNamePattern  = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")
	cookieValuePattern = regexp.MustCompile(`^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$`)
)

func DecodeEnvelope(payload []byte) (Envelope, error) {
	if len(payload) == 0 || len(payload) > MaxFrameBytes {
		return nil, ErrInvalidFrame
	}
	if !utf8.Valid(payload) {
		return nil, ErrInvalidEnvelope
	}
	fields := readObject(payload)
	if fields.err != nil {
		return nil, fields.err
	}
	version := fields.count("v")
	if version != Version {
		return nil, ErrInvalidEnvelope
	}
	var envelope Envelope
	var err error
	switch {
	case fields.has("op"):
		envelope, err = decodeRequest(fields)
	case fields.has("ok"):
		envelope, err = decodeReply(fields)
	case fields.has("event"):
		envelope, err = decodeEvent(fields)
	default:
		return nil, ErrInvalidEnvelope
	}
	if err != nil {
		return nil, err
	}
	return envelope, nil
}

func DecodeRequest(payload []byte) (Request, error) {
	envelope, err := DecodeEnvelope(payload)
	if err != nil {
		return Request{}, err
	}
	request, ok := envelope.(Request)
	if !ok {
		return Request{}, ErrInvalidEnvelope
	}
	return request, nil
}

// CorrelationID recovers a correctly formed ID for reporting an invalid request.
func CorrelationID(payload []byte) string {
	if len(payload) == 0 || len(payload) > MaxFrameBytes || !utf8.Valid(payload) {
		return ""
	}
	fields := readObject(payload)
	var id string
	fields.match("id", &id, uuidPattern)
	if fields.err != nil {
		return ""
	}
	return id
}

func decodeRequest(fields *wireObject) (Request, error) {
	request := Request{V: Version}
	fields.match("id", &request.ID, uuidPattern)
	fields.read("op", &request.Op)
	if request.Op != "submit" && request.Op != "pick_directory" {
		fields.match("jobId", &request.JobID, uuidPattern)
	}
	switch request.Op {
	case "submit":
		spec, err := decodeSpec(fields.take("spec"))
		if err != nil {
			return Request{}, err
		}
		request.Spec = &spec
		source, err := decodeSource(fields.take("source"))
		if err != nil {
			return Request{}, err
		}
		request.Source = &source
	case "pause", "cancel", "get":
	case "resume":
		source, err := decodeSource(fields.take("source"))
		if err != nil {
			return Request{}, err
		}
		request.Source = &source
	case "subscribe":
		fields.read("afterSeq", &request.AfterSeq)
	case "chunks":
		request.From = fields.count("from")
		limit := fields.count("limit")
		if limit < 1 || limit > 256 {
			return Request{}, ErrInvalidEnvelope
		}
		request.Limit = int(limit)
	case "pick_directory":
		for _, field := range []struct {
			name string
			dest **string
		}{{"initialDir", &request.InitialDir}, {"title", &request.Title}} {
			if fields.has(field.name) {
				var value string
				fields.read(field.name, &value)
				if strings.ContainsRune(value, 0) {
					return Request{}, ErrInvalidEnvelope
				}
				*field.dest = &value
			}
		}
	default:
		return Request{}, ErrInvalidEnvelope
	}
	return request, fields.finish()
}

func decodeSpec(body []byte) (Spec, error) {
	fields := readObject(body)
	var spec Spec
	fields.match("jobId", &spec.JobID, uuidPattern)
	fields.read("provider", &spec.Provider)
	fields.read("fileId", &spec.FileID)
	fields.read("fileName", &spec.FileName)
	fields.readNullable("expectedBytes", &spec.ExpectedBytes)
	fields.readNullable("expectedSha256", &spec.ExpectedSHA256)
	fields.readPaths(&spec.SaveDir, &spec.RelativePath)
	if !slices.Contains(providers, spec.Provider) || (spec.ExpectedSHA256 != nil && !digestPattern.MatchString(*spec.ExpectedSHA256)) {
		return Spec{}, ErrInvalidEnvelope
	}
	return spec, fields.finish()
}

func decodeSource(body []byte) (Source, error) {
	fields := readObject(body)
	var source Source
	var headers [][]*string
	var cookies []json.RawMessage
	fields.read("url", &source.URL)
	fields.read("headers", &headers)
	fields.read("cookies", &cookies)
	if fields.finish() != nil || !validSourceURL(source.URL) || len(headers) > len(allowedHeaderNames) {
		return Source{}, ErrInvalidEnvelope
	}
	source.Headers = make([]Header, 0, len(headers))
	seen := make(map[string]bool, len(headers))
	for _, header := range headers {
		if len(header) != 2 || header[0] == nil || header[1] == nil {
			return Source{}, ErrInvalidEnvelope
		}
		name, value := *header[0], *header[1]
		if !slices.Contains(allowedHeaderNames, name) || seen[name] || strings.ContainsAny(value, "\r\n\x00") {
			return Source{}, ErrInvalidEnvelope
		}
		seen[name] = true
		source.Headers = append(source.Headers, Header{name, value})
	}
	source.Cookies = make([]Cookie, 0, len(cookies))
	for _, rawCookie := range cookies {
		cookieFields := readObject(rawCookie)
		var cookie Cookie
		cookieFields.match("name", &cookie.Name, cookieNamePattern)
		cookieFields.match("value", &cookie.Value, cookieValuePattern)
		if err := cookieFields.finish(); err != nil {
			return Source{}, err
		}
		source.Cookies = append(source.Cookies, cookie)
	}
	return source, nil
}

func decodeReply(fields *wireObject) (Reply, error) {
	reply := Reply{V: Version}
	fields.match("id", &reply.ID, uuidPattern)
	fields.read("ok", &reply.OK)
	switch {
	case !reply.OK:
		fields.read("error", &reply.Error)
		fields.optionalString("message", &reply.Message, func(s string) bool { return s != "" })
		if !slices.Contains(errorCodes, reply.Error) {
			return Reply{}, ErrInvalidEnvelope
		}
	case fields.has("snapshot"):
		snapshot, err := decodeSnapshot(fields.take("snapshot"))
		if err != nil {
			return Reply{}, err
		}
		reply.Snapshot = &snapshot
	case fields.has("path"):
		var directory DirectorySelection
		fields.readNullable("path", &directory.Path)
		fields.read("cancelled", &directory.Cancelled)
		if directory.Cancelled != (directory.Path == nil) || (directory.Path != nil && *directory.Path == "") {
			return Reply{}, ErrInvalidEnvelope
		}
		reply.Directory = &directory
	default:
		var chunks []json.RawMessage
		fields.read("chunks", &chunks)
		reply.Chunks = make([]Chunk, 0, len(chunks))
		for _, rawChunk := range chunks {
			chunk, err := decodeChunk(rawChunk)
			if err != nil {
				return Reply{}, err
			}
			reply.Chunks = append(reply.Chunks, chunk)
		}
		var next *float64
		fields.readNullable("next", &next)
		if next != nil {
			count := fields.safeCount(*next)
			reply.Next = &count
		}
	}
	return reply, fields.finish()
}

func decodeEvent(fields *wireObject) (Event, error) {
	event := Event{V: Version}
	fields.read("event", &event.Event)
	if event.Event != "progress" {
		return Event{}, ErrInvalidEnvelope
	}
	snapshot, err := decodeSnapshot(fields.take("snapshot"))
	if err != nil {
		return Event{}, err
	}
	event.Snapshot = snapshot
	return event, fields.finish()
}

func decodeChunk(body []byte) (Chunk, error) {
	fields := readObject(body)
	var chunk Chunk
	chunk.Index = fields.count("index")
	chunk.Attempts = fields.count("attempts")
	fields.read("start", &chunk.Start)
	fields.read("end", &chunk.End)
	fields.read("state", &chunk.State)
	if !slices.Contains(chunkStates, chunk.State) {
		return Chunk{}, ErrInvalidEnvelope
	}
	return chunk, fields.finish()
}

func decodeSnapshot(body []byte) (Snapshot, error) {
	fields := readObject(body)
	var snapshot Snapshot
	fields.match("jobId", &snapshot.JobID, uuidPattern)
	fields.read("seq", &snapshot.Seq)
	fields.read("phase", &snapshot.Phase)
	fields.read("mode", &snapshot.Mode)
	fields.read("committedBytes", &snapshot.CommittedBytes)
	fields.readNullable("totalBytes", &snapshot.TotalBytes)
	fields.read("bytesPerSecond", &snapshot.BytesPerSecond)
	fields.readNullable("etaSeconds", &snapshot.ETASeconds)
	fields.readNullable("sha256", &snapshot.SHA256)
	fields.readNullable("error", &snapshot.Error)
	fields.readPaths(&snapshot.SaveDir, &snapshot.RelativePath)
	counts := readObject(fields.take("chunkCounts"))
	snapshot.ChunkCounts = ChunkCounts{
		Pending: counts.count("pending"), InFlight: counts.count("inFlight"), Committed: counts.count("committed"),
	}
	if counts.finish() != nil || !slices.Contains(phases, snapshot.Phase) || !slices.Contains(modes, snapshot.Mode) ||
		snapshot.BytesPerSecond < 0 || (snapshot.ETASeconds != nil && *snapshot.ETASeconds < 0) ||
		(snapshot.SHA256 != nil && !digestPattern.MatchString(*snapshot.SHA256)) ||
		(snapshot.Error != nil && !slices.Contains(errorCodes, *snapshot.Error)) {
		return Snapshot{}, ErrInvalidEnvelope
	}
	return snapshot, fields.finish()
}

// wireObject consumes fields by exact, case-sensitive name. Finish rejects leftovers.
type wireObject struct {
	fields map[string]json.RawMessage
	err    error
}

func readObject(body []byte) *wireObject {
	decoder := json.NewDecoder(bytes.NewReader(body))
	object := &wireObject{fields: make(map[string]json.RawMessage)}
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		object.err = ErrInvalidEnvelope
		return object
	}
	for decoder.More() {
		token, err := decoder.Token()
		name, ok := token.(string)
		if err != nil || !ok || object.has(name) {
			object.err = ErrInvalidEnvelope
			return object
		}
		var raw json.RawMessage
		if err := decoder.Decode(&raw); err != nil {
			object.err = ErrInvalidEnvelope
			return object
		}
		object.fields[name] = raw
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		object.err = ErrInvalidEnvelope
		return object
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		object.err = ErrInvalidEnvelope
	}
	return object
}

func (object *wireObject) has(name string) bool {
	_, found := object.fields[name]
	return found
}

func (object *wireObject) take(name string) json.RawMessage {
	value, found := object.fields[name]
	if !found {
		object.err = ErrInvalidEnvelope
	}
	delete(object.fields, name)
	return value
}

func (object *wireObject) read(name string, value any) {
	raw := object.take(name)
	if bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, value) != nil {
		object.err = ErrInvalidEnvelope
	}
}

func (object *wireObject) readNullable(name string, value any) {
	if json.Unmarshal(object.take(name), value) != nil {
		object.err = ErrInvalidEnvelope
	}
}

func (object *wireObject) optionalString(name string, value *string, valid func(string) bool) {
	if object.has(name) {
		object.read(name, value)
		if !valid(*value) {
			object.err = ErrInvalidEnvelope
		}
	}
}

func (object *wireObject) readPaths(saveDir, relativePath *string) {
	object.optionalString("saveDir", saveDir, ValidSaveDir)
	object.optionalString("relativePath", relativePath, ValidRelativePath)
}

func (object *wireObject) match(name string, value *string, pattern *regexp.Regexp) {
	object.read(name, value)
	if !pattern.MatchString(*value) {
		object.err = ErrInvalidEnvelope
	}
}

func (object *wireObject) count(name string) int64 {
	var value float64
	object.read(name, &value)
	return object.safeCount(value)
}

func (object *wireObject) safeCount(value float64) int64 {
	if value < 0 || value > maxSafeCount || math.Trunc(value) != value {
		object.err = ErrInvalidEnvelope
		return 0
	}
	return int64(value)
}

func (object *wireObject) finish() error {
	if len(object.fields) != 0 {
		return ErrInvalidEnvelope
	}
	return object.err
}
