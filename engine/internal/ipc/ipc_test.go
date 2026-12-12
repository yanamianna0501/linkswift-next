package ipc

import (
	"bytes"
	"encoding/binary"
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
	for _, host := range []string{"256.0.0.1", "example.42", "1.2.3.4.5", "1.09", "0x100000000"} {
		if validSourceURL("https://" + host + "/") {
			t.Error(host)
		}
	}
	for _, host := range []string{"127.1", "0x7f.0.0.1", "[::1]", "1.example"} {
		if !validSourceURL("https://" + host + "/") {
			t.Error(host)
		}
	}
	if !validSourceURL("https://example.org/中文?ticket=%2F%25") {
		t.Fatal("rejected valid escapes")
	}
}
