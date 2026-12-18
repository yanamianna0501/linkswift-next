package ipc

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const (
	fixtureDirectory = "../../../packages/protocol/fixtures"
	testID           = "be80ef74-3591-4235-b9b5-8af5e295dbd0"
	testJobID        = "e74381f7-1d14-49bc-bc52-a22eb377d0d9"
)

type fixture struct {
	Name  string          `json:"name"`
	Kind  string          `json:"kind"`
	Valid bool            `json:"valid"`
	File  string          `json:"file"`
	Value json.RawMessage `json:"value"`
}

func fixtureBytes(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(fixtureDirectory, name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func readFixtures(t *testing.T, name string) []fixture {
	t.Helper()
	var fixtures []fixture
	if err := json.Unmarshal(fixtureBytes(t, name), &fixtures); err != nil {
		t.Fatal(err)
	}
	return fixtures
}

func checkKind(t *testing.T, envelope Envelope, kind string) {
	t.Helper()
	var actual string
	switch envelope.(type) {
	case Request:
		actual = "request"
	case Reply:
		actual = "reply"
	case Event:
		actual = "event"
	}
	if actual != kind {
		t.Fatalf("decoded %T, expected %s", envelope, kind)
	}
}

func TestSharedEnvelopes(t *testing.T) {
	for _, fixture := range readFixtures(t, "envelopes.json") {
		t.Run(fixture.Name, func(t *testing.T) {
			decoded, err := DecodeEnvelope(fixture.Value)
			if (err == nil) != fixture.Valid {
				t.Fatalf("decode error = %v, expected valid = %t", err, fixture.Valid)
			}
			if err != nil {
				return
			}
			checkKind(t, decoded, fixture.Kind)
			encoded, err := EncodeEnvelope(decoded)
			if err != nil {
				t.Fatal(err)
			}
			again, err := DecodeEnvelope(encoded)
			if err != nil || !reflect.DeepEqual(again, decoded) {
				t.Fatalf("round trip changed %T, error = %v", decoded, err)
			}
		})
	}
}

func TestSharedFrames(t *testing.T) {
	for _, fixture := range readFixtures(t, "frames.json") {
		t.Run(fixture.Name, func(t *testing.T) {
			frame := fixtureBytes(t, fixture.File)
			decoded, err := DecodeFrame(frame)
			if (err == nil) != fixture.Valid {
				t.Fatalf("decode error = %v, expected valid = %t", err, fixture.Valid)
			}
			if err != nil {
				return
			}
			checkKind(t, decoded, fixture.Kind)
			encoded, err := EncodeFrame(decoded)
			if err != nil || !bytes.Equal(encoded, frame) {
				t.Fatalf("encoding differs from the shared binary frame, error = %v", err)
			}
		})
	}
}

func TestSharedSeparatorBoundary(t *testing.T) {
	var fixture struct {
		ID, Token, Padding, PayloadSHA256 string
		Repeat                            int
	}
	if err := json.Unmarshal(fixtureBytes(t, "frame-boundary.json"), &fixture); err != nil {
		t.Fatal(err)
	}
	title := strings.Repeat(fixture.Token, fixture.Repeat) + fixture.Padding
	request := Request{V: Version, ID: fixture.ID, Op: "pick_directory", Title: &title}
	frame, err := EncodeFrame(request)
	if err != nil || len(frame) != MaxFrameBytes+prefixBytes {
		t.Fatalf("encoded frame length=%d, error=%v", len(frame), err)
	}
	digest := sha256.Sum256(frame[prefixBytes:])
	if hex.EncodeToString(digest[:]) != fixture.PayloadSHA256 {
		t.Fatal("escaped payload differs from shared fixture")
	}
	parsed, err := DecodeFrame(frame)
	if err != nil || !reflect.DeepEqual(parsed, request) {
		t.Fatalf("boundary frame did not round-trip, error=%v", err)
	}
	title += "a"
	if _, err := EncodeFrame(request); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("oversized envelope error = %v", err)
	}
}

func TestFrameLimit(t *testing.T) {
	request := Request{
		V: Version, ID: testID, Op: "submit",
		Spec:   &Spec{JobID: testJobID, Provider: "mockdrive"},
		Source: &Source{URL: "http://localhost/", Headers: []Header{}, Cookies: []Cookie{}},
	}
	small, err := EncodeFrame(request)
	if err != nil {
		t.Fatal(err)
	}
	request.Spec.FileName = strings.Repeat("a", MaxFrameBytes+prefixBytes-len(small))
	frame, err := EncodeFrame(request)
	if err != nil || len(frame) != MaxFrameBytes+prefixBytes {
		t.Fatalf("encoded frame length=%d, error=%v", len(frame), err)
	}
	parsed, err := DecodeFrame(frame)
	if err != nil || parsed.(Request).Spec.FileName != request.Spec.FileName {
		t.Fatalf("exact-size frame did not round-trip, error=%v", err)
	}
	request.Spec.FileName += "a"
	if _, err := EncodeFrame(request); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("oversized envelope error = %v", err)
	}
	var oversizedPrefix [4]byte
	binary.LittleEndian.PutUint32(oversizedPrefix[:], MaxFrameBytes+1)
	if _, err := ReadFrame(bytes.NewReader(oversizedPrefix[:])); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("oversized read error = %v", err)
	}
}

func TestStreamFrames(t *testing.T) {
	frameA := fixtureBytes(t, "submit.bin")
	frameB := fixtureBytes(t, "progress.bin")
	var stream bytes.Buffer
	writer := shortWriter{stream: &stream}
	for _, frame := range [][]byte{frameA, frameB} {
		if err := WriteFrame(writer, frame[prefixBytes:]); err != nil {
			t.Fatal(err)
		}
	}
	for _, frame := range [][]byte{frameA, frameB} {
		payload, err := ReadFrame(&stream)
		if err != nil || !bytes.Equal(payload, frame[prefixBytes:]) {
			t.Fatalf("stream payload mismatch, error = %v", err)
		}
	}
	if _, err := ReadFrame(&stream); !errors.Is(err, io.EOF) {
		t.Fatalf("empty stream error = %v", err)
	}
	for _, incomplete := range [][]byte{frameA[:prefixBytes-1], frameA[:prefixBytes], frameA[:len(frameA)-1]} {
		if _, err := ReadFrame(bytes.NewReader(incomplete)); !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("partial stream error = %v", err)
		}
	}
}

type shortWriter struct{ stream *bytes.Buffer }

func (w shortWriter) Write(data []byte) (int, error) {
	return w.stream.Write(data[:1])
}

func TestRequestChecksRequiredFieldsAndRejectsDuplicateKeys(t *testing.T) {
	request := `{"v":1,"id":"` + testID + `","op":"resume","jobId":"` + testJobID + `","source":{"url":"https://example.invalid/","headers":[],"cookies":[]}}`
	for _, replacement := range []struct{ from, to string }{
		{`"v":1`, `"v":2,"v":1`},
		{`"v":1`, `"v":"1"`},
		{`"jobId"`, `"JobID"`},
		{`"headers":[]`, `"headers":null`},
		{`"headers":[]`, `"headers":[["referer",null]]`},
		{`"headers":[]`, `"headers":[["referer","x","y"]]`},
		{`"cookies":[]`, `"cookies":[{"name":"A","value":null}]`},
		{`"cookies":[]`, `"cookies":[{"name":"A","value":"","value":"b"}]`},
		{`"cookies":[]`, `"cookies":[{"name":"A","value":"","extra":"b"}]`},
		{`https://example.invalid/`, `https://example.invalid:65536/`},
		{`https://example.invalid/`, `https://[not-an-ip]/`},
	} {
		modified := strings.Replace(request, replacement.from, replacement.to, 1)
		if _, err := DecodeRequest([]byte(modified)); !errors.Is(err, ErrInvalidEnvelope) {
			t.Errorf("accepted %s, error = %v", modified, err)
		}
	}
	if id := CorrelationID([]byte(strings.Replace(request, `"v":1`, `"v":2`, 1))); id != testID {
		t.Errorf("could not recover the ID from a rejected request: %q", id)
	}
	if id := CorrelationID([]byte(strings.Replace(request, `"v":1`, `"v":2,"v":1`, 1))); id != "" {
		t.Errorf("recovered the ID from an ambiguous request: %q", id)
	}
}

func TestUInt(t *testing.T) {
	for _, rejected := range []string{"", "01", "+1", "-0", "1.0", "1e0", " 8", "７", "9223372036854775808"} {
		if _, err := ParseUInt(rejected); err == nil {
			t.Errorf("accepted %q", rejected)
		}
	}
	max, err := ParseUInt("9223372036854775807")
	if err != nil || max != math.MaxInt64 {
		t.Fatalf("parsed max = %v, error = %v", max, err)
	}
	if _, err := EncodeEnvelope(Request{V: Version, ID: testID, Op: "subscribe", JobID: testJobID, AfterSeq: -1}); err == nil {
		t.Fatal("encoded a negative UInt")
	}
}

func TestValidBasename(t *testing.T) {
	for _, allowed := range []string{".hidden", "..hidden", "report..bin", "文件😀.bin", "COM10.txt"} {
		if !ValidBasename(allowed) {
			t.Errorf("rejected safe basename %q", allowed)
		}
	}
	for _, rejected := range []string{"", ".", "..", "../x", "..\\x", "/a", "a/b", "C:a", "a:stream", "a\x00b", "a\nb", "a.", "a ", "COM1.bin", "nul.txt", "LPT¹.txt"} {
		if ValidBasename(rejected) {
			t.Errorf("accepted unsafe basename %q", rejected)
		}
	}
	request := Request{
		V: Version, ID: testID, Op: "submit",
		Spec:   &Spec{JobID: testJobID, Provider: "mockdrive", FileName: "../bad"},
		Source: &Source{URL: "https://example.invalid/", Headers: []Header{}, Cookies: []Cookie{}},
	}
	if _, err := EncodeEnvelope(request); err != nil {
		t.Fatalf("the wire representation accepts arbitrary filenames: %v", err)
	}
}

func TestSaveDirCharacterLimit(t *testing.T) {
	path := "/" + strings.Repeat("🍃", 4095)
	if !ValidSaveDir(path) || ValidSaveDir(path+"a") {
		t.Fatal("saveDir limit must count Unicode code points")
	}
}

func TestNestedDuplicateKeysAndEscapes(t *testing.T) {
	for _, raw := range []string{
		`{"a":[[{"x":1,"\u0078":2}]]}`,
		`{"source":{"cookies":[{"name":"a","name":"b"}]}}`,
		`{"snapshot":{"chunkCounts":{"pending":0,"pending":1}}}`,
	} {
		if UniqueKeys([]byte(raw)) {
			t.Errorf("accepted %s", raw)
		}
	}
	if !UniqueKeys([]byte(`[{"key":1},{"key":2}]`)) {
		t.Fatal("distinct objects share a key set")
	}
	for _, suffix := range []string{"/%", "/%GG", "/?a=%0", "/?a=%gg", "#%zz"} {
		if validSourceURL("https://example.org" + suffix) {
			t.Errorf("accepted %s", suffix)
		}
	}
	for _, host := range []string{"256.0.0.1", "example.42", "1.2.3.4.5", "1.09", "0x100000000", "127.1", "0x7f.0.0.1"} {
		if validSourceURL("https://" + host + "/") {
			t.Error(host)
		}
	}
	for _, host := range []string{"127.0.0.1", "[::1]", "1.example"} {
		if !validSourceURL("https://" + host + "/") {
			t.Error(host)
		}
	}
	if !validSourceURL("https://example.org/中文?ticket=%2F%25") {
		t.Fatal("rejected valid escapes")
	}
}

type countingWriter struct {
	bytes.Buffer
	calls int
}

func (w *countingWriter) Write(p []byte) (int, error) {
	w.calls++
	return w.Buffer.Write(p)
}

func TestContiguousNativeFrame(t *testing.T) {
	frame := fixtureBytes(t, "progress.bin")
	w := new(countingWriter)
	if err := WriteFrame(w, frame[prefixBytes:]); err != nil || w.calls != 1 || !bytes.Equal(w.Bytes(), frame) {
		t.Fatal("frame fragmented", w.calls, err)
	}
}

func TestTypedOutboundRejectsInvalidFields(t *testing.T) {
	snapshot := Snapshot{JobID: testJobID, Phase: "queued", Mode: "unknown"}
	bad := snapshot
	bad.ChunkCounts.Pending = maxSafeCount + 1
	next := int64(-1)
	for _, v := range []Envelope{
		Event{V: 1, Event: "progress", Snapshot: bad},
		Event{V: 1, Event: "other", Snapshot: snapshot},
		Reply{V: 1, ID: testID, OK: true, Snapshot: &snapshot, Chunks: []Chunk{}},
		Reply{V: 1, ID: testID, OK: true, Chunks: []Chunk{}, Next: &next},
		Reply{V: 1, ID: testID, OK: true, Directory: &DirectorySelection{}},
		Reply{V: 1, ID: testID, Error: "IO", Snapshot: &snapshot},
		Request{V: 1, ID: testID, Op: "get", JobID: testJobID, Limit: 1},
		Request{V: 1, ID: testID, Op: "resume", JobID: testJobID, Source: &Source{URL: "https://example.org", Cookies: []Cookie{}, Headers: []Header{{"referer", "x\v"}}}},
	} {
		if _, err := EncodeEnvelope(v); !errors.Is(err, ErrInvalidEnvelope) {
			t.Fatal(v, err)
		}
	}
}

func TestHTTPFieldValueASCII(t *testing.T) {
	for ch := 0; ch < 128; ch++ {
		h := Header{"authorization", "a" + string(rune(ch)) + "b"}
		want := ch == 9 || ch >= 32 && ch < 127
		if ValidHeader(h) != want {
			t.Errorf("wrong validation for 0x%02x", ch)
		}
	}
}

func TestOutboxKeepsLatestPerJobAndEveryPhase(t *testing.T) {
	out := NewOutbox(2)
	ids := []string{testID, testJobID}
	for seq := UInt(1); seq <= 1000; seq++ {
		for _, id := range ids {
			ev := Event{V: 1, Event: "progress", Snapshot: Snapshot{JobID: id, Seq: seq, Phase: "downloading", Mode: "range"}}
			out.Enqueue(&ev)
		}
	}
	if len(out.latest) != 2 || out.queue.Len() != 4 {
		t.Fatal("unbounded progress", out.queue.Len())
	}
	for _, id := range ids {
		out.Enqueue(Event{V: 1, Event: "progress", Snapshot: Snapshot{JobID: id, Seq: 1001, Phase: "paused", Mode: "range"}})
		out.Enqueue(Event{V: 1, Event: "progress", Snapshot: Snapshot{JobID: id, Seq: 1002, Phase: "canceled", Mode: "range"}})
	}
	out.Close()
	seen := make(map[string][]UInt)
	for {
		<-out.Ready()
		v, ok := out.Pop()
		if !ok {
			break
		}
		s := v.(Event).Snapshot
		seen[s.JobID] = append(seen[s.JobID], s.Seq)
	}
	for _, id := range ids {
		if !reflect.DeepEqual(seen[id], []UInt{1, 1000, 1001, 1002}) {
			t.Fatal(id, seen[id])
		}
	}
}

func TestChunkAndPickerParity(t *testing.T) {
	path := "../escape"
	one, two := int64(1), int64(2)
	a := Chunk{Index: 1, Start: 10, End: 20, State: "pending"}
	b := a
	b.Index++
	reversed := a
	reversed.Start = 21
	over := make([]Chunk, 257)
	for i := range over {
		over[i] = a
		over[i].Index = int64(i)
	}
	for _, tc := range []struct {
		reply Reply
		valid bool
	}{
		{Reply{Directory: &DirectorySelection{Path: &path}}, false},
		{Reply{Chunks: []Chunk{reversed}}, false},
		{Reply{Chunks: []Chunk{a, b}}, true},
		{Reply{Chunks: []Chunk{b, a}}, false},
		{Reply{Chunks: []Chunk{a, a}}, false},
		{Reply{Chunks: []Chunk{a}, Next: &one}, false},
		{Reply{Chunks: []Chunk{a}, Next: &two}, true},
		{Reply{Chunks: []Chunk{}, Next: &two}, false},
		{Reply{Chunks: over}, false},
		{Reply{Chunks: over[:256]}, true},
	} {
		r := tc.reply
		r.V, r.ID, r.OK = 1, testID, true
		raw, err := json.Marshal(replyWire(r))
		if err != nil {
			t.Fatal(err)
		}
		_, enc := EncodeEnvelope(r)
		_, dec := DecodeEnvelope(raw)
		if (enc == nil) != tc.valid || (dec == nil) != tc.valid {
			t.Fatalf("encode=%v decode=%v expected %t", enc, dec, tc.valid)
		}
	}
	page := Reply{Chunks: []Chunk{a, b}}
	if page.ValidPage(1, 1) || page.ValidPage(2, 2) || !page.ValidPage(1, 2) {
		t.Fatal("request page bounds")
	}
}

func TestEscapesAndCookieBudget(t *testing.T) {
	for _, v := range []string{`"\ud800"`, `"\uDfff"`, `{"\uD800":true}`, `"\uD800\uD800"`} {
		if UniqueKeys([]byte(v)) {
			t.Fatal("accepted", v)
		}
	}
	for _, v := range []string{`"\\ud800"`, `"\uD800\udc00"`, `"�"`} {
		if !UniqueKeys([]byte(v)) {
			t.Fatal("rejected", v)
		}
	}
	source := Source{URL: "https://example.org/", Headers: []Header{}, Cookies: []Cookie{{"k", strings.Repeat("x", MaxCookieBytes-2)}}}
	if !validSource(source) {
		t.Fatal("exact header limit")
	}
	source.Cookies[0].Value += "x"
	if validSource(source) {
		t.Fatal("accepted oversized header")
	}
	source.Cookies = make([]Cookie, MaxCookies+1)
	for i := range source.Cookies {
		source.Cookies[i] = Cookie{"a", "b"}
	}
	if validSource(source) {
		t.Fatal("accepted oversized cookie list")
	}
}

func TestOutboxBoundsAndFairEviction(t *testing.T) {
	for _, bytesOnly := range []bool{true, false} {
		o := NewOutbox(3)
		if bytesOnly {
			o.byteLimit = 1024
		}
		reply := Reply{V: 1, ID: testID, Error: "IO"}
		for range o.hardLimit + 1 {
			o.Enqueue(reply)
		}
		select {
		case <-o.Failed():
		default:
			t.Fatal("overflow not signaled")
		}
		if o.WaitRoom(t.Context()) || o.queue.Len() > o.hardLimit || o.bytes > o.byteLimit {
			t.Fatal("unbounded reliable messages")
		}
	}
	o := NewOutbox(2)
	send := func(id string) {
		o.Enqueue(Event{V: 1, Event: "progress", Snapshot: Snapshot{JobID: id, Phase: "downloading"}})
	}
	for _, id := range []string{"a", "b", "c", "a", "b", "a", "c"} {
		send(id)
	}
	if o.latest["b"] != nil || o.latest["a"] == nil || o.latest["c"] == nil {
		t.Fatal("did not evict oldest update")
	}
	for _, id := range []string{"a", "b", "c", "a", "c"} {
		v, ok := o.Pop()
		if !ok || v.(Event).Snapshot.JobID != id {
			t.Fatal(v)
		}
	}
	if o.bytes != 0 || o.order.Len() != 0 {
		t.Fatal("outbox accounting leak")
	}
}

func TestOutboxReservesFrozenProgressBeforePhaseChange(t *testing.T) {
	out := NewOutbox(1)
	event := Event{V: 1, Event: "progress", Snapshot: Snapshot{JobID: testID, Phase: "downloading", Mode: "range"}}
	out.Enqueue(event)
	event.Snapshot.Seq++
	out.Enqueue(event)
	for range out.hardLimit - 1 {
		out.Enqueue(Reply{V: 1, ID: testID, Error: "IO"})
	}
	event.Snapshot.Phase = "paused"
	out.Enqueue(event)
	select {
	case <-out.Failed():
	default:
		t.Fatal("missing overflow signal")
	}
	if out.queue.Len()-len(out.latest) > out.hardLimit {
		t.Fatal("frozen progress exceeded reliable count")
	}
}
