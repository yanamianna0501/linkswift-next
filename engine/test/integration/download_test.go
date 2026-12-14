//go:build integration

package integration

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

type drive struct {
	*process
	Origin      string   `json:"origin"`
	CrossOrigin string   `json:"crossOrigin"`
	FaultModes  []string `json:"faultModes"`
}

type driveRequest struct {
	Timestamp int64             `json:"timestamp"`
	Cross     bool              `json:"cross"`
	Method    string            `json:"method"`
	Path      string            `json:"path"`
	Query     map[string]string `json:"query"`
	Headers   map[string]string `json:"headers"`
}

type driveRecords struct {
	Requests []driveRequest `json:"requests"`
	Streams  struct {
		Active int `json:"active"`
		Peak   int `json:"peak"`
	} `json:"streams"`
}

func startDrive(t *testing.T, slowDelayMS int) *drive {
	t.Helper()
	d := &drive{process: startProcess(t, readLine, "node", "mock-drive.mjs", strconv.Itoa(slowDelayMS))}
	d.read(t, d)
	return d
}

func (d *drive) read(t *testing.T, result any) {
	t.Helper()
	if err := json.Unmarshal(d.receive(t), result); err != nil {
		t.Fatal(err)
	}
}

func (d *drive) fixture(t *testing.T, id string) fixture {
	t.Helper()
	d.send(t, []byte(fmt.Sprintf("{\"fixture\":%q}\n", id)))
	var f fixture
	d.read(t, &f)
	if f.ID != id || f.Size == "" || f.SHA256 == "" {
		t.Fatalf("invalid fixture metadata: %+v", f)
	}
	return f
}

func (d *drive) records(t *testing.T) driveRecords {
	t.Helper()
	d.send(t, []byte("{\"records\":true}\n"))
	var records driveRecords
	d.read(t, &records)
	return records
}

func (d *drive) url(id, mode string) string {
	return d.Origin + "/files/" + id + "?case=" + mode
}

func (r driveRecords) forFile(id, mode string) []driveRequest {
	var selected []driveRequest
	for _, request := range r.Requests {
		if request.Path == "/files/"+id && request.Query["case"] == mode {
			selected = append(selected, request)
		}
	}
	return selected
}

func (r driveRequest) isProbe() bool {
	return r.Method == "GET" && r.Headers["range"] == "bytes=0-0" && r.Headers["if-range"] == ""
}

func (r driveRecords) fileBodies(id, mode string) []driveRequest {
	var selected []driveRequest
	for _, request := range r.forFile(id, mode) {
		if request.Method == "GET" && !request.isProbe() {
			selected = append(selected, request)
		}
	}
	return selected
}

func assertPublished(t *testing.T, dir string, f fixture, result snapshot) {
	t.Helper()
	if result.Phase != "completed" || result.CommittedBytes != f.Size || result.TotalBytes != f.Size || result.SHA256 != f.SHA256 || result.Error != "" {
		t.Fatalf("unexpected completed snapshot: %+v (want %s bytes, sha256 %s)", result, f.Size, f.SHA256)
	}
	file, err := os.Open(filepath.Join(dir, f.Name))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	hash := sha256.New()
	n, err := io.Copy(hash, file)
	if err != nil {
		t.Fatal(err)
	}
	if sum := hex.EncodeToString(hash.Sum(nil)); sum != f.SHA256 || strconv.FormatInt(n, 10) != f.Size {
		t.Fatalf("published bytes = %d, sha256 = %s; want %s, %s", n, sum, f.Size, f.SHA256)
	}
}

func assertMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("expected %s to be absent, stat returned %v", path, err)
	}
}

func findPart(t *testing.T, jobID string, roots ...string) string {
	t.Helper()
	var part string
	for _, root := range roots {
		err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.Name() == jobID+".part" {
				part = path
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return part
}

func TestNativeMessagingFixtures(t *testing.T) {
	d := startDrive(t, 4)
	download := t.TempDir()
	h := startHost(t, t.TempDir(), download)

	read := func(name string) []byte {
		t.Helper()
		b, err := os.ReadFile(filepath.Join("../../../packages/protocol/fixtures", name+".bin"))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	h.send(t, read("malformed-json"))
	subscribe := read("subscribe")
	var request struct{ ID string }
	if err := json.Unmarshal(subscribe[4:], &request); err != nil {
		t.Fatal(err)
	}
	h.send(t, subscribe)
	if result := h.reply(t, request.ID); result.OK || result.Error != "NOT_FOUND" {
		t.Fatalf("unexpected reply for unknown subscription: %+v", result)
	}

	f := d.fixture(t, "tiny")
	submit := read("submit")
	var payload struct {
		ID   string
		Spec map[string]string
	}
	if err := json.Unmarshal(submit[4:], &payload); err != nil {
		t.Fatal(err)
	}
	f.Name = payload.Spec["fileName"]
	payload.Spec["fileId"] = f.ID
	payload.Spec["expectedBytes"] = f.Size
	payload.Spec["expectedSha256"] = f.SHA256
	body, err := json.Marshal(map[string]any{
		"v": 1, "id": payload.ID, "op": "submit", "spec": payload.Spec,
		"source": at(d.url(f.ID, "range")),
	})
	if err != nil {
		t.Fatal(err)
	}
	h.send(t, frame(body))
	if reply := h.reply(t, payload.ID); !reply.OK {
		t.Fatalf("fixture submit rejected: %s", reply.Error)
	}
	assertPublished(t, download, f, h.wait(t, payload.Spec["jobId"], "completed"))
}

func TestMockDriveTransfers(t *testing.T) {
	d := startDrive(t, 4)
	cases := []struct {
		mode   string
		id     string
		result string
		code   string
	}{
		{mode: "range", id: "empty", result: "completed"},
		{mode: "range", id: "one", result: "completed"},
		{mode: "range", id: "multi", result: "completed"},
		{mode: "ignore-range", id: "multi", result: "completed"},
		{mode: "no-head", id: "tiny", result: "completed"},
		{mode: "bad-range", id: "tiny", result: "failed", code: "RANGE_INVALID"},
		{mode: "short-body", id: "tiny", result: "failed", code: "RETRY_EXHAUSTED"},
		{mode: "transient-503", id: "tiny", result: "completed"},
		{mode: "rate-limited", id: "tiny", result: "completed"},
		{mode: "expired", id: "tiny", result: "needs_source", code: "AUTH_EXPIRED"},
		// The replacement generation stays stable, but its bytes no longer match the submitted digest.
		{mode: "etag-change", id: "tiny", result: "failed", code: "HASH_MISMATCH"},
		{mode: "etag-change", id: "one", result: "failed", code: "HASH_MISMATCH"},
		{mode: "short-body", id: "one", result: "failed", code: "RETRY_EXHAUSTED"},
		{mode: "transient-503", id: "one", result: "completed"},
		{mode: "rate-limited", id: "one", result: "completed"},
		{mode: "hash-mismatch", id: "tiny", result: "failed", code: "HASH_MISMATCH"},
		{mode: "slow", id: "multi", result: "completed"},
		{mode: "redirect-same", id: "tiny", result: "completed"},
		{mode: "redirect-cross", id: "tiny", result: "completed"},
	}

	var tested []string
	for _, tc := range cases {
		if !slices.Contains(tested, tc.mode) {
			tested = append(tested, tc.mode)
		}
		t.Run(tc.mode+"/"+tc.id, func(t *testing.T) {
			download := t.TempDir()
			f := d.fixture(t, tc.id)
			h := startHost(t, t.TempDir(), download)
			s := at(d.url(f.ID, tc.mode))
			if strings.HasPrefix(tc.mode, "redirect-") {
				s.URL += "&auth=all&requires=mockdrive"
				s.Headers = [][2]string{
					{"authorization", "Bearer mock_access_token"}, {"referer", d.Origin + "/"},
					{"user-agent", "LinkSwift-MockDrive/1.0"},
				}
				s.Cookies = []cookie{{Name: "mock_session", Value: "classroom"}}
			}

			jobID := h.submit(t, f, s)
			result := h.wait(t, jobID, tc.result)
			if result.Error != tc.code {
				t.Fatalf("job error = %q, want %q, snapshot %+v", result.Error, tc.code, result)
			}
			if tc.result == "completed" {
				assertPublished(t, download, f, result)
			} else {
				assertMissing(t, filepath.Join(download, f.Name))
			}

			switch tc.mode {
			case "expired":
				s.URL += "&ticket=renewed"
				h.request(t, "resume", map[string]any{"jobId": jobID, "source": s})
				assertPublished(t, download, f, h.wait(t, jobID, "completed"))
			case "ignore-range":
				if result.Mode != "stream" {
					t.Fatalf("range-ignoring source used mode %q", result.Mode)
				}
			case "range", "no-head":
				if result.Mode != "range" {
					t.Fatalf("range-capable source used mode %q", result.Mode)
				}
				requests := d.records(t).forFile(f.ID, tc.mode)
				if len(requests) == 0 || requests[0].Method != "GET" ||
					requests[0].Headers["range"] != "bytes=0-0" || requests[0].Headers["accept-encoding"] != "identity" {
					t.Fatal("source was not probed with a one-byte identity GET")
				}
			case "short-body", "transient-503", "rate-limited":
				requests := d.records(t).fileBodies(f.ID, tc.mode)
				if len(requests) < 2 || len(requests) > 6 {
					t.Fatalf("expected a bounded retry after %s, got %d body requests", tc.mode, len(requests))
				}
				if tc.mode == "rate-limited" && requests[1].Timestamp-requests[0].Timestamp < 1000 {
					t.Fatal("retry started before the 1-second Retry-After interval")
				}
			case "etag-change":
				requests := d.records(t).forFile(f.ID, tc.mode)
				if len(requests) != 4 || !requests[0].isProbe() || !requests[2].isProbe() ||
					requests[1].Headers["if-range"] != `"`+f.SHA256+`"` ||
					requests[3].Headers["if-range"] != `"`+f.SHA256+`-changed"` || result.CommittedBytes != "0" {
					t.Fatalf("expected a new conditional transfer after re-probe and no reusable bytes: %+v, %+v", requests, result)
				}
			case "redirect-same", "redirect-cross":
				assertRedirect(t, d, f.ID, tc.mode)
			}
		})
	}
	slices.Sort(tested)
	slices.Sort(d.FaultModes)
	if !slices.Equal(tested, d.FaultModes) {
		t.Fatalf("tested fixture modes %v, drive exposes %v", tested, d.FaultModes)
	}
}

func assertRedirect(t *testing.T, d *drive, id, mode string) {
	t.Helper()
	targets := 0
	for _, request := range d.records(t).forFile(id, mode) {
		if request.Query["target"] != "1" {
			continue
		}
		targets++
		fields := []string{"cookie", "authorization", "referer"}
		values := []string{"mock_session=classroom", "Bearer mock_access_token", d.Origin + "/"}
		if mode == "redirect-cross" {
			values = []string{"", "", ""}
		}
		for i, field := range fields {
			if request.Headers[field] != values[i] {
				t.Errorf("%s target has unexpected %s presence", mode, field)
			}
		}
		if request.Cross != (mode == "redirect-cross") {
			t.Errorf("%s target used the wrong origin", mode)
		}
	}
	if targets == 0 {
		t.Fatalf("%s had no target request", mode)
	}
}
