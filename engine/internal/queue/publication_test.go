//go:build darwin || linux || windows

package queue

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

const publicationData = "verified contents"

func stagePublication(t *testing.T, e *Engine) (*job, string, string) {
	t.Helper()
	digest := sha256.Sum256([]byte(publicationData))
	j := newJob(checkpoint.Record{
		Spec:    ipc.Spec{JobID: testID, FileName: "done.bin", RelativePath: "Course/Week 1"},
		SaveDir: e.output, Phase: "verifying", Mode: "stream", Size: int64(len(publicationData)),
		Digest: hex.EncodeToString(digest[:]), SequenceEnd: sequenceBlock,
	}, 1)
	part, err := e.partPath(&j.record, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(part, []byte(publicationData), 0600); err != nil {
		t.Fatal(err)
	}
	dir, err := destinationDir(e.output, j.record.Spec.RelativePath, true)
	if err != nil {
		t.Fatal(err)
	}
	return j, part, filepath.Join(dir, j.record.Spec.FileName)
}

func TestPublishWithoutHardLinks(t *testing.T) {
	state, downloads := t.TempDir(), t.TempDir()
	e, err := Open(state, downloads)
	if err != nil {
		t.Fatal(err)
	}
	j, part, dst := stagePublication(t, e)
	e.linkFile = func(src, dst string) error {
		return &os.LinkError{Op: "link", Old: src, New: dst, Err: syscall.EPERM}
	}
	if err := os.WriteFile(dst, []byte("existing download"), 0600); err != nil {
		t.Fatal(err)
	}
	// A directory is also a collision, even if Link reports EPERM.
	if err := os.Mkdir(filepath.Join(filepath.Dir(dst), "done (1).bin"), 0700); err != nil {
		t.Fatal(err)
	}
	if failure := e.publish(e.ctx, j, j.record.Digest); failure != nil {
		t.Fatal(failure)
	}
	if j.record.Phase != "completed" || !j.record.Published || j.record.MovePending || j.record.PublishName != "done (2).bin" {
		t.Fatalf("unexpected publication state: %+v", j.record)
	}
	if data, err := os.ReadFile(dst); err != nil || string(data) != "existing download" {
		t.Fatalf("existing destination = %q, %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(filepath.Dir(dst), j.record.PublishName)); err != nil || string(data) != publicationData {
		t.Fatalf("published destination = %q, %v", data, err)
	}
	if _, err := os.Lstat(part); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("staging file still exists: %v", err)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(state, downloads)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	got := reopened.jobs[testID]
	if !got.record.Published || got.record.Phase != "completed" || got.snapshot().CommittedBytes != ipc.UInt(len(publicationData)) {
		t.Fatalf("unexpected recovered publication: %+v", got.snapshot())
	}
}

func TestPublishPropagatesLinkErrors(t *testing.T) {
	for _, cause := range []error{syscall.EACCES, syscall.ENOSPC, fs.ErrNotExist} {
		t.Run(cause.Error(), func(t *testing.T) {
			e, err := Open(t.TempDir(), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			j, part, dst := stagePublication(t, e)
			linkErr := &os.LinkError{Op: "link", Old: part, New: dst, Err: cause}
			e.linkFile = func(string, string) error { return linkErr }
			if err := e.publishCandidate(&j.record, part, dst); err != linkErr || j.record.MovePending {
				t.Fatalf("publishCandidate = %v, movePending = %v", err, j.record.MovePending)
			}
			if failure := e.publish(e.ctx, j, j.record.Digest); failure == nil || failure.Code != "IO" {
				t.Fatalf("publish = %v, want IO", failure)
			}
			if _, err := os.Lstat(dst); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("unexpected destination: %v", err)
			}
			if data, err := os.ReadFile(part); err != nil || string(data) != publicationData {
				t.Fatalf("staging data = %q, %v", data, err)
			}
		})
	}
}

func TestUnsupportedLinkErrnos(t *testing.T) {
	for _, cause := range []error{syscall.ENOTSUP, syscall.EOPNOTSUPP, syscall.EXDEV, syscall.EINVAL, syscall.EPERM} {
		if !unsupportedLink(&os.LinkError{Err: cause}) {
			t.Errorf("did not recognize unsupported link error %v", cause)
		}
	}
	if runtime.GOOS == "windows" {
		for _, cause := range []syscall.Errno{1, 17, 50, 87} {
			if !unsupportedLink(&os.LinkError{Err: cause}) {
				t.Errorf("did not recognize Windows link error %d", cause)
			}
		}
		for _, cause := range []syscall.Errno{5, 112} {
			if unsupportedLink(&os.LinkError{Err: cause}) {
				t.Errorf("treated Windows link error %d as unsupported", cause)
			}
		}
	}
}

func TestExclusiveMoveRejectsConcurrentDestination(t *testing.T) {
	e, err := Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	_, part, dst := stagePublication(t, e)
	if _, err := os.Lstat(dst); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("destination initially exists: %v", err)
	}
	if err := os.WriteFile(dst, []byte("concurrent download"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := moveExclusive(part, dst); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("moveExclusive = %v, want ErrExist", err)
	}
	if data, err := os.ReadFile(dst); err != nil || string(data) != "concurrent download" {
		t.Fatalf("existing destination = %q, %v", data, err)
	}
	if data, err := os.ReadFile(part); err != nil || string(data) != publicationData {
		t.Fatalf("staging data = %q, %v", data, err)
	}
}

func TestRecoverExclusivePublication(t *testing.T) {
	for _, tc := range []struct {
		name       string
		move       bool
		replace    string
		wantFinish bool
	}{
		{name: "move completed", move: true, wantFinish: true},
		{name: "collision before move"},
		{name: "replaced destination", move: true, replace: "unrelated content"},
		{name: "truncated destination", move: true, replace: "short"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state, downloads := t.TempDir(), t.TempDir()
			e, err := Open(state, downloads)
			if err != nil {
				t.Fatal(err)
			}
			j, part, dst := stagePublication(t, e)
			j.record.PublishName = j.record.Spec.FileName
			e.linkFile = func(string, string) error { return errors.ErrUnsupported }
			if tc.move {
				if err := e.publishCandidate(&j.record, part, dst); err != nil {
					t.Fatal(err)
				}
			} else {
				j.record.MovePending = true
				if err := e.store.Save(&j.record, nil); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(dst, []byte(publicationData), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.replace != "" {
				if err := os.WriteFile(dst, []byte(tc.replace), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := e.Close(); err != nil {
				t.Fatal(err)
			}
			e, err = Open(state, downloads)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			record := e.jobs[testID].record
			if record.Published != tc.wantFinish || record.MovePending {
				t.Fatalf("unexpected recovered record: %+v", record)
			}
			if tc.wantFinish && (record.Phase != "completed" || record.Digest != j.record.Digest) {
				t.Fatalf("publication was not recovered: %+v", record)
			}
			if !tc.wantFinish && (record.Phase != "needs_source" || record.Digest != "" || record.PublishName != "") {
				t.Fatalf("unexpected recovery of unfinished publication: %+v", record)
			}
			if !tc.move {
				if data, err := os.ReadFile(part); err != nil || string(data) != publicationData {
					t.Fatalf("staging data = %q, %v", data, err)
				}
			}
			wantData := publicationData
			if tc.replace != "" {
				wantData = tc.replace
			}
			if data, err := os.ReadFile(dst); err != nil || string(data) != wantData {
				t.Fatalf("destination = %q, %v, want %q", data, err, wantData)
			}
		})
	}
}
