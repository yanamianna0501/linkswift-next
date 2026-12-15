package ipc

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"regexp"
	"slices"
	"strconv"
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
	errorCodes         = []string{"INVALID", "DENIED", "NOT_FOUND", "CONFLICT", "AUTH_EXPIRED", "SOURCE_CHANGED", "RANGE_INVALID", "RETRY_EXHAUSTED", "IO", "HASH_MISMATCH", "DISK_FULL"}
	allowedHeaderNames = []string{"user-agent", "referer", "authorization"}
	cookieNamePattern  = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")
	cookieValuePattern = regexp.MustCompile(`^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$`)
)

func DecodeEnvelope(payload []byte) (Envelope, error) {
	if len(payload) == 0 || len(payload) > MaxFrameBytes {
		return nil, ErrInvalidFrame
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
	fields := readFields(payload)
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
	if needsJobID(request.Op) {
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
	case "pause", "cancel", "get", "reveal_in_folder", "get_info", "get_config", "pause_all", "clear_history":
	case "set_priority":
		fields.read("priority", &request.Priority)
		if !request.Priority.Valid() {
			return Request{}, ErrInvalidEnvelope
		}
	case "set_config":
		p, err := decodePatch(readFields(fields.take("config")))
		if err != nil {
			return Request{}, err
		}
		request.Config = &p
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
	fields := readFields(body)
	var spec Spec
	fields.match("jobId", &spec.JobID, uuidPattern)
	fields.read("provider", &spec.Provider)
	fields.read("fileId", &spec.FileID)
	fields.read("fileName", &spec.FileName)
	fields.readNullable("expectedBytes", &spec.ExpectedBytes)
	fields.readNullable("expectedSha256", &spec.ExpectedSHA256)
	fields.readPaths(&spec.SaveDir, &spec.RelativePath)
	fields.options(&spec.Priority, &spec.ConflictPolicy)
	spec.ExpectedHash = fields.hash("expectedHash")
	if !spec.ValidOptions() {
		return Spec{}, ErrInvalidEnvelope
	}
	if !slices.Contains(providers, spec.Provider) || (spec.ExpectedSHA256 != nil && !digestPattern.MatchString(*spec.ExpectedSHA256)) {
		return Spec{}, ErrInvalidEnvelope
	}
	return spec, fields.finish()
}

// ValidHeader checks v1 header names and HTTP field content (RFC 9110).
func ValidHeader(header Header) bool {
	return utf8.ValidString(header[1]) && slices.Contains(allowedHeaderNames, header[0]) && !strings.ContainsFunc(header[1], func(r rune) bool {
		return r < 0x20 && r != '\t' || r == 0x7f
	})
}

func decodeSource(body []byte) (Source, error) {
	fields := readFields(body)
	var source Source
	var headers [][]*string
	var cookies []json.RawMessage
	fields.read("url", &source.URL)
	if fields.has("mirrors") {
		fields.read("mirrors", &source.Mirrors)
		if !ValidMirrors(source.Mirrors) {
			return Source{}, ErrInvalidEnvelope
		}
		if len(source.Mirrors) == 0 {
			source.Mirrors = nil
		}
	}
	fields.read("headers", &headers)
	fields.read("cookies", &cookies)
	if fields.finish() != nil || !validSourceURL(source.URL) || len(headers) > len(allowedHeaderNames) || len(cookies) > MaxCookies {
		return Source{}, ErrInvalidEnvelope
	}
	source.Headers = make([]Header, 0, len(headers))
	seen := make(map[string]bool, len(headers))
	for _, header := range headers {
		if len(header) != 2 || header[0] == nil || header[1] == nil {
			return Source{}, ErrInvalidEnvelope
		}
		name, value := *header[0], *header[1]
		if seen[name] || !ValidHeader(Header{name, value}) {
			return Source{}, ErrInvalidEnvelope
		}
		seen[name] = true
		source.Headers = append(source.Headers, Header{name, value})
	}
	source.Cookies = make([]Cookie, 0, len(cookies))
	for _, rawCookie := range cookies {
		cookieFields := readFields(rawCookie)
		var cookie Cookie
		cookieFields.read("name", &cookie.Name)
		cookieFields.read("value", &cookie.Value)
		if err := cookieFields.finish(); err != nil {
			return Source{}, err
		}
		source.Cookies = append(source.Cookies, cookie)
	}
	if !source.cacheCookies() {
		return Source{}, ErrInvalidEnvelope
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
	case fields.has("config"):
		c, err := DecodeConfig(fields.take("config"))
		if err != nil {
			return Reply{}, err
		}
		reply.Config = &c
	case fields.has("info"):
		info := readFields(fields.take("info"))
		var i EngineInfo
		info.read("engineVersion", &i.EngineVersion)
		if info.count("protocolVersion") != Version {
			return Reply{}, ErrInvalidEnvelope
		}
		i.ProtocolVersion = Version
		info.read("platform", &i.Platform)
		info.read("arch", &i.Arch)
		var caps []*string
		info.read("capabilities", &caps)
		i.Capabilities = make([]string, len(caps))
		for k, c := range caps {
			if c == nil {
				return Reply{}, ErrInvalidEnvelope
			}
			i.Capabilities[k] = *c
		}
		c, err := DecodeConfig(info.take("config"))
		if err != nil || info.finish() != nil {
			return Reply{}, ErrInvalidEnvelope
		}
		i.Config = c
		reply.Info = &i
	case fields.has("revealed"):
		var revealed bool
		fields.read("revealed", &revealed)
		if !revealed {
			return Reply{}, ErrInvalidEnvelope
		}
		fields.read("path", &reply.Revealed)
	case fields.has("affected"):
		n := fields.count("affected")
		reply.Affected = &n
	case fields.has("cleared"):
		n := fields.count("cleared")
		reply.Cleared = &n
	case fields.has("path"):
		var directory DirectorySelection
		fields.readNullable("path", &directory.Path)
		fields.read("cancelled", &directory.Cancelled)
		reply.Directory = &directory
	default:
		var chunks []json.RawMessage
		fields.read("chunks", &chunks)
		if len(chunks) > 256 {
			return Reply{}, ErrInvalidEnvelope
		}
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
	if !validReply(reply) {
		return Reply{}, ErrInvalidEnvelope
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
	fields := readFields(body)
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
	fields := readFields(body)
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
	fields.options(&snapshot.Priority, &snapshot.ConflictPolicy)
	snapshot.VerifiedHash = fields.hash("verifiedHash")
	if fields.has("skippedExisting") {
		fields.read("skippedExisting", &snapshot.SkippedExisting)
	}
	counts := readFields(fields.take("chunkCounts"))
	snapshot.ChunkCounts = ChunkCounts{
		Pending: counts.count("pending"), InFlight: counts.count("inFlight"), Committed: counts.count("committed"),
	}
	if counts.finish() != nil || !validSnapshot(snapshot) {
		return Snapshot{}, ErrInvalidEnvelope
	}
	return snapshot, fields.finish()
}

// pairedEscapes runs on syntactically valid JSON before encoding/json can
// replace a lone surrogate. Skip escaped backslashes, including literal "\\u".
func pairedEscapes(data []byte) bool {
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		i++
		if data[i] != 'u' {
			continue
		}
		code, _ := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
		i += 4
		if code < 0xd800 || code > 0xdfff {
			continue
		}
		if code >= 0xdc00 || i+7 > len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
			return false
		}
		low, err := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
		if err != nil || low < 0xdc00 || low > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

// UniqueKeys checks every object, including those embedded in array values.
// Token decodes escaped keys before comparison. UseNumber avoids float overflow.
func UniqueKeys(data []byte) bool {
	// Enforce the standard library nesting limit before recursion.
	if !utf8.Valid(data) || !json.Valid(data) || !pairedEscapes(data) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var value func() bool
	value = func() bool {
		tok, err := d.Token()
		if err != nil {
			return false
		}
		switch tok {
		case json.Delim('{'):
			seen := make(map[string]bool)
			for d.More() {
				key, err := d.Token()
				name, ok := key.(string)
				if err != nil || !ok || seen[name] {
					return false
				}
				seen[name] = true
				if !value() {
					return false
				}
			}
		case json.Delim('['):
			for d.More() {
				if !value() {
					return false
				}
			}
		default:
			return true
		}
		_, err = d.Token()
		return err == nil
	}
	if !value() {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

// wireObject consumes fields by exact, case-sensitive name. Finish rejects leftovers.
type wireObject struct {
	fields map[string]json.RawMessage
	err    error
}

func readObject(body []byte) *wireObject {
	if !UniqueKeys(body) {
		return &wireObject{err: ErrInvalidEnvelope}
	}
	return readFields(body)
}

// Nested fields have already passed the recursive key check.
func readFields(body []byte) *wireObject {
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

// ValidState checks the wire enums also used by durable snapshots.
func ValidState(phase, mode, code string) bool {
	return slices.Contains(phases, phase) && slices.Contains(modes, mode) &&
		(code == "" || slices.Contains(errorCodes, code))
}

func ValidDigest(value string) bool { return digestPattern.MatchString(value) }
