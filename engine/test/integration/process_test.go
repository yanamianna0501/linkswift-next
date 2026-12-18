//go:build integration

package integration

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
)

const maxFrame = 1 << 20

var hostBinary string

func TestMain(m *testing.M) {
	os.Exit(run(m))
}

func run(m *testing.M) int {
	if hostBinary = os.Getenv("LINKSWIFT_TEST_HOST"); hostBinary != "" {
		absolute, err := filepath.Abs(hostBinary)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		if _, err := exec.LookPath(absolute); err != nil {
			fmt.Fprintln(os.Stderr, "LINKSWIFT_TEST_HOST:", err)
			return 1
		}
		hostBinary = absolute
		return m.Run()
	}

	dir, err := os.MkdirTemp("", "linkswift-integration-")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(dir)
	hostBinary = filepath.Join(dir, "linkswift-host")
	if runtime.GOOS == "windows" {
		hostBinary += ".exe"
	}
	build := exec.Command("go", "build", "-trimpath", "-o", hostBinary, "./cmd/linkswift-host")
	build.Dir = "../.."
	cache, err := filepath.Abs("../../../.cache")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	build.Env = append(os.Environ(), "CGO_ENABLED=0", "GOCACHE="+filepath.Join(cache, "go-build"),
		"GOPATH="+filepath.Join(cache, "gopath"), "GOMODCACHE="+filepath.Join(cache, "gomod"))
	build.Stdout = os.Stdout
	build.Stderr = os.Stderr
	if err := build.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return m.Run()
}

type process struct {
	cmd   *exec.Cmd
	input io.WriteCloser
	lines chan []byte
	done  chan error
	log   lockedBuffer
}

type lockedBuffer struct {
	mu    sync.Mutex
	bytes bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bytes.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bytes.String()
}

func startProcess(t *testing.T, read func(*bufio.Reader) ([]byte, error), path string, args ...string) *process {
	t.Helper()
	proc := &process{
		cmd:   exec.Command(path, args...),
		lines: make(chan []byte, 1024),
		done:  make(chan error, 1),
	}
	proc.cmd.Stderr = &proc.log
	var err error
	proc.input, err = proc.cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := proc.cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := proc.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		reader := bufio.NewReader(output)
		for {
			line, err := read(reader)
			if err != nil {
				if err != io.EOF && err != io.ErrUnexpectedEOF {
					fmt.Fprintln(&proc.log, "reading process output:", err)
				}
				break
			}
			proc.lines <- line
		}
		close(proc.lines)
		proc.done <- proc.cmd.Wait()
		close(proc.done)
	}()
	t.Cleanup(func() {
		_ = proc.input.Close()
		select {
		case err := <-proc.done:
			if err != nil {
				t.Errorf("process shutdown: %v (%s)", err, proc.log.String())
			}
		case <-time.After(3 * time.Second):
			t.Errorf("process did not exit after stdin closed (%s)", proc.log.String())
			_ = proc.cmd.Process.Kill()
			select {
			case <-proc.done:
			case <-time.After(3 * time.Second):
				t.Error("process did not exit after being killed")
			}
		}
	})
	return proc
}

func (p *process) receive(t *testing.T) []byte {
	t.Helper()
	select {
	case line, ok := <-p.lines:
		if !ok {
			t.Fatalf("process closed its output: %s", p.log.String())
		}
		return line
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for process output: %s", p.log.String())
	}
	return nil
}

func (p *process) send(t *testing.T, data []byte) {
	t.Helper()
	if _, err := p.input.Write(data); err != nil {
		t.Fatalf("writing to process: %v (%s)", err, p.log.String())
	}
}

func readLine(r *bufio.Reader) ([]byte, error) {
	return r.ReadBytes('\n')
}

func readFrame(r *bufio.Reader) ([]byte, error) {
	var size uint32
	if err := binary.Read(r, binary.LittleEndian, &size); err != nil {
		return nil, err
	}
	if size == 0 || size > maxFrame {
		return nil, fmt.Errorf("invalid native frame size %d", size)
	}
	body := make([]byte, size)
	_, err := io.ReadFull(r, body)
	return body, err
}

func frame(body []byte) []byte {
	data := make([]byte, 4+len(body))
	binary.LittleEndian.PutUint32(data, uint32(len(body)))
	copy(data[4:], body)
	return data
}

type host struct {
	*process
	events []snapshot
	wire   bytes.Buffer
}

func startHost(t *testing.T, stateDir, downloadDir string, extra ...string) *host {
	t.Helper()
	return startHostWithFlags(t, stateDir, downloadDir, append([]string{"--allow-loopback"}, extra...)...)
}

func startHostWithFlags(t *testing.T, stateDir, downloadDir string, flags ...string) *host {
	t.Helper()
	args := append([]string{"--state-dir", stateDir, "--download-dir", downloadDir}, flags...)
	return &host{process: startProcess(t, readFrame, hostBinary, args...)}
}

type hash struct {
	Algorithm string `json:"algorithm"`
	Value     string `json:"value"`
}

type snapshot struct {
	VerifiedHash    *hash  `json:"verifiedHash"`
	Priority        string `json:"priority"`
	ConflictPolicy  string `json:"conflictPolicy"`
	SkippedExisting bool   `json:"skippedExisting"`
	JobID           string `json:"jobId"`
	Seq             string `json:"seq"`
	Phase           string `json:"phase"`
	Mode            string `json:"mode"`
	CommittedBytes  string `json:"committedBytes"`
	TotalBytes      string `json:"totalBytes"`
	SHA256          string `json:"sha256"`
	Error           string `json:"error"`
	SaveDir         string `json:"saveDir"`
	RelativePath    string `json:"relativePath"`
}

type chunk struct {
	Start    string `json:"start"`
	End      string `json:"end"`
	State    string `json:"state"`
	Index    int    `json:"index"`
	Attempts int    `json:"attempts"`
}

type envelope struct {
	Affected *int              `json:"affected"`
	Cleared  *int              `json:"cleared"`
	Config   map[string]string `json:"config"`
	V        int               `json:"v"`
	ID       string            `json:"id"`
	OK       bool              `json:"ok"`
	Event    string            `json:"event"`
	Snapshot snapshot          `json:"snapshot"`
	Error    string            `json:"error"`
	Chunks   []chunk           `json:"chunks"`
	Next     *int              `json:"next"`
}

func uuid() string {
	var data [16]byte
	_, _ = rand.Read(data[:])
	return fmt.Sprintf("%x-%x-%x-%x-%x", data[0:4], data[4:6], data[6:8], data[8:10], data[10:16])
}

func (h *host) receiveEnvelope(t *testing.T) envelope {
	t.Helper()
	body := h.receive(t)
	h.wire.Write(body)
	var result envelope
	if err := json.Unmarshal(body, &result); err != nil || result.V != 1 {
		t.Fatalf("unexpected native host output: %s (%v)", body, err)
	}
	return result
}

func (h *host) reply(t *testing.T, id string) envelope {
	t.Helper()
	for {
		result := h.receiveEnvelope(t)
		if result.Event == "progress" {
			h.events = append(h.events, result.Snapshot)
			continue
		}
		if result.ID != id {
			t.Fatalf("reply correlation mismatch: got %q, want %q", result.ID, id)
		}
		return result
	}
}

func (h *host) request(t *testing.T, op string, data map[string]any) envelope {
	t.Helper()
	id := uuid()
	data["v"], data["id"], data["op"] = 1, id, op
	body, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	h.send(t, frame(body))
	result := h.reply(t, id)
	if !result.OK {
		t.Fatalf("%s failed: %s", op, result.Error)
	}
	return result
}

func (h *host) get(t *testing.T, jobID string) snapshot {
	t.Helper()
	return h.request(t, "get", map[string]any{"jobId": jobID}).Snapshot
}

func (h *host) wait(t *testing.T, jobID string, phases ...string) snapshot {
	t.Helper()
	var result snapshot
	for end := time.Now().Add(45 * time.Second); time.Now().Before(end); {
		result = h.get(t, jobID)
		for _, phase := range phases {
			if result.Phase == phase {
				return result
			}
		}
		switch result.Phase {
		case "failed", "canceled", "completed", "needs_source", "paused":
			t.Fatalf("job ended in %s (%s), wanted %v", result.Phase, result.Error, phases)
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("job timed out waiting for %v: %+v", phases, result)
	return result
}

type cookie struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type source struct {
	URL     string      `json:"url"`
	Headers [][2]string `json:"headers"`
	Cookies []cookie    `json:"cookies"`
}

func at(url string) source {
	return source{URL: url, Headers: [][2]string{}, Cookies: []cookie{}}
}

type fixture struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Size   string `json:"size"`
	SHA256 string `json:"sha256"`
}

func (h *host) submit(t *testing.T, f fixture, s source) string {
	t.Helper()
	return h.submitTo(t, f, s, "", "")
}

func (h *host) submitTo(t *testing.T, f fixture, s source, saveDir, relativePath string) string {
	t.Helper()
	id := uuid()
	spec := map[string]any{
		"jobId": id, "provider": "mockdrive", "fileId": f.ID, "fileName": f.Name,
		"expectedBytes": f.Size, "expectedSha256": f.SHA256,
	}
	if saveDir != "" {
		spec["saveDir"] = saveDir
	}
	if relativePath != "" {
		spec["relativePath"] = relativePath
	}
	h.request(t, "submit", map[string]any{
		"spec": spec, "source": s,
	})
	return id
}
