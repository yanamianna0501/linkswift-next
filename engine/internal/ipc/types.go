package ipc

import (
	"encoding/json"
	"strconv"
	"strings"
)

const Version = 1

// UInt is a nonnegative signed 64-bit value represented as a decimal string on the wire.
type UInt int64

func (n UInt) MarshalJSON() ([]byte, error) {
	if n < 0 {
		return nil, ErrInvalidEnvelope
	}
	return strconv.AppendQuote(nil, strconv.FormatInt(int64(n), 10)), nil
}

func (n *UInt) UnmarshalJSON(data []byte) error {
	var value string
	if json.Unmarshal(data, &value) != nil {
		return ErrInvalidEnvelope
	}
	parsed, err := ParseUInt(value)
	if err != nil {
		return err
	}
	*n = parsed
	return nil
}

// ParseUInt accepts the canonical decimal representation used by the protocol.
func ParseUInt(value string) (UInt, error) {
	if len(value) == 0 || len(value) > 19 || (len(value) > 1 && value[0] == '0') {
		return 0, ErrInvalidEnvelope
	}
	for _, digit := range value {
		if digit < '0' || digit > '9' {
			return 0, ErrInvalidEnvelope
		}
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, ErrInvalidEnvelope
	}
	return UInt(parsed), nil
}

type Header [2]string

type Cookie struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

const MaxCookies = 256
const MaxCookieBytes = 32 << 10

// Sources are immutable after decoding. Keep the derived header off the wire.
type Source struct {
	cookieHeader string
	Mirrors      []string `json:"mirrors,omitempty"`
	URL          string   `json:"url"`
	Headers      []Header `json:"headers"`
	Cookies      []Cookie `json:"cookies"`
}

type Spec struct {
	JobID          string         `json:"jobId"`
	Provider       string         `json:"provider"`
	FileID         string         `json:"fileId"`
	FileName       string         `json:"fileName"`
	ExpectedBytes  *UInt          `json:"expectedBytes"`
	ExpectedSHA256 *string        `json:"expectedSha256"`
	ExpectedHash   *ExpectedHash  `json:"expectedHash,omitempty"`
	ConflictPolicy ConflictPolicy `json:"conflictPolicy,omitempty"`
	Priority       JobPriority    `json:"priority,omitempty"`
	SaveDir        string         `json:"saveDir,omitempty"`
	RelativePath   string         `json:"relativePath,omitempty"`
}

type Chunk struct {
	Index    int64  `json:"index"`
	Start    UInt   `json:"start"`
	End      UInt   `json:"end"`
	Attempts int64  `json:"attempts"`
	State    string `json:"state"`
}

type ChunkCounts struct {
	Pending   int64 `json:"pending"`
	InFlight  int64 `json:"inFlight"`
	Committed int64 `json:"committed"`
}

type Snapshot struct {
	JobID           string         `json:"jobId"`
	Seq             UInt           `json:"seq"`
	Phase           string         `json:"phase"`
	Mode            string         `json:"mode"`
	CommittedBytes  UInt           `json:"committedBytes"`
	TotalBytes      *UInt          `json:"totalBytes"`
	BytesPerSecond  float64        `json:"bytesPerSecond"`
	ETASeconds      *float64       `json:"etaSeconds"`
	ChunkCounts     ChunkCounts    `json:"chunkCounts"`
	SHA256          *string        `json:"sha256"`
	Error           *string        `json:"error"`
	Priority        JobPriority    `json:"priority,omitempty"`
	ConflictPolicy  ConflictPolicy `json:"conflictPolicy,omitempty"`
	VerifiedHash    *ExpectedHash  `json:"verifiedHash,omitempty"`
	SkippedExisting bool           `json:"skippedExisting,omitempty"`
	SaveDir         string         `json:"saveDir,omitempty"`
	RelativePath    string         `json:"relativePath,omitempty"`
}

type DownloadSource = Source
type JobSpec = Spec
type JobSnapshot = Snapshot

type Envelope interface{ isEnvelope() }

type Request struct {
	V          int
	ID         string
	Op         string
	JobID      string
	Spec       *Spec
	Source     *Source
	AfterSeq   UInt
	From       int64
	Limit      int
	InitialDir *string
	Title      *string
	Config     *EngineConfigPatch
	Priority   JobPriority
}

func (Request) isEnvelope() {}

type Reply struct {
	V        int
	ID       string
	OK       bool
	Snapshot *Snapshot
	// A non-nil empty slice represents an empty chunks page.
	Chunks    []Chunk
	Next      *int64
	Directory *DirectorySelection
	Info      *EngineInfo
	Config    *EngineConfig
	Revealed  *string // the path, present only for successful reveal replies
	Affected  *int64
	Cleared   *int64
	Error     string
	Message   string
}

func (Reply) isEnvelope() {}

type DirectorySelection struct {
	Path      *string `json:"path"`
	Cancelled bool    `json:"cancelled"`
}

type Event struct {
	V        int      `json:"v"`
	Event    string   `json:"event"`
	Snapshot Snapshot `json:"snapshot"`
}

func (Event) isEnvelope() {}

func (s Source) CookieHeader() (string, bool) {
	if s.cookieHeader != "" {
		return s.cookieHeader, true
	}
	ok := s.cacheCookies()
	return s.cookieHeader, ok
}

func (s *Source) cacheCookies() bool {
	if len(s.Cookies) > MaxCookies {
		return false
	}
	var b strings.Builder
	for i, c := range s.Cookies {
		separator := ""
		if i > 0 {
			separator = "; "
		}
		if len(separator)+len(c.Name)+len(c.Value)+1 > MaxCookieBytes-b.Len() ||
			!cookieNamePattern.MatchString(c.Name) || !cookieValuePattern.MatchString(c.Value) {
			return false
		}
		b.WriteString(separator)
		b.WriteString(c.Name)
		b.WriteByte('=')
		b.WriteString(c.Value)
	}
	s.cookieHeader = b.String()
	return true
}
