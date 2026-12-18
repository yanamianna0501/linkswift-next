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
	"time"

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
			want := "IO"
			if cause == syscall.ENOSPC {
				want = "DISK_FULL"
			}
			if failure := e.publish(e.ctx, j, j.record.Digest); failure == nil || failure.Code != want {
				t.Fatalf("publish = %v, want %s", failure, want)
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

func TestPublicationDurabilityAndRetry(t *testing.T) {
	for _, step := range []string{"sync", "checkpoint", "move"} {
		t.Run(step, func(t *testing.T) {
			e := testEngine(t)
			j, part, dst := stagePublication(t, e)
			e.jobs[testID] = j
			var events []string
			s := e.NewSession(func(v ipc.Envelope) {
				if event, ok := v.(ipc.Event); ok {
					events = append(events, event.Snapshot.Phase)
				}
			})
			defer s.Close()
			s.Handle(ipc.Request{Op: "subscribe", JobID: testID})
			if step == "move" {
				e.linkFile = func(string, string) error { return errors.ErrUnsupported }
			}
			want := "IO"
			if step == "checkpoint" {
				want = "DISK_FULL"
				e.save = func(r *checkpoint.Record, f *os.File) error {
					if r.Published {
						return syscall.ENOSPC
					}
					return e.store.Save(r, f)
				}
			} else {
				e.syncPublication = func(string, string, bool) error { return syscall.EIO }
			}
			if failure := e.publish(e.ctx, j, j.record.Digest); failure == nil || failure.Code != want {
				t.Fatal(failure)
			}
			if j.record.Published || j.record.Phase == "completed" || j.record.PublishName == "" || len(events) != 0 {
				t.Fatal(j.record, events)
			}
			j.mu.Lock()
			defer j.mu.Unlock()
			if err := e.phase(j, "failed", want); err != nil {
				t.Fatal(err)
			}
			records, err := e.store.Load()
			if err != nil || len(records) != 1 || records[0].Published || records[0].PublishName == "" {
				t.Fatal(records, err)
			}
			e.save, e.syncPublication = e.store.Save, syncPublication
			if code := e.resume(j, ipc.Source{URL: "https://example.org/"}); code != "" {
				t.Fatal(code)
			}
			if len(events) != 2 || events[0] != "failed" || events[1] != "completed" || !j.record.Published {
				t.Fatal(events, j.record)
			}
			if data, err := os.ReadFile(dst); err != nil || string(data) != publicationData {
				t.Fatal(string(data), err)
			}
			if _, err := os.Stat(part); !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if entries, err := os.ReadDir(filepath.Dir(dst)); err != nil || len(entries) != 1 {
				t.Fatal(entries, err)
			}
		})
	}
}

func TestPublicationInspectionErrorPreservesIntentAndPart(t *testing.T) {
	e := testEngine(t)
	j, part, dst := stagePublication(t, e)
	r := j.record
	r.Mode, r.ETag, r.PublishName = "range", `"v"`, r.Spec.FileName
	r.Mark(0)
	if err := e.store.Save(&r, nil); err != nil {
		t.Fatal(err)
	}
	// A non-directory component reliably fails inspection even as root.
	dir := filepath.Dir(dst)
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := e.recover(r); err == nil {
		t.Fatal("expected destination inspection error")
	}
	if data, err := os.ReadFile(part); err != nil || string(data) != publicationData {
		t.Fatal("lost complete staging file", string(data), err)
	}
	records, err := e.store.Load()
	if err != nil || len(records) != 1 || records[0].PublishName != r.PublishName ||
		records[0].Digest != r.Digest || !records[0].Has(0) {
		t.Fatal("lost publication intent", records, err)
	}
}

func TestInterruptedLinkDoesNotExposeUserFileToResume(t *testing.T) {
	for _, change := range []string{"edit", "truncate", "rename"} {
		t.Run(change, func(t *testing.T) {
			state, downloads := t.TempDir(), t.TempDir()
			e, err := Open(state, downloads)
			if err != nil {
				t.Fatal(err)
			}
			j, part, dst := stagePublication(t, e)
			r := j.record
			r.Mode, r.ETag, r.PublishName = "range", `"v"`, r.Spec.FileName
			r.Mark(0)
			if err := e.store.Save(&r, nil); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(part, dst); err != nil {
				t.Fatal(err)
			}
			if err := e.Close(); err != nil {
				t.Fatal(err)
			}
			want := publicationData
			switch change {
			case "edit":
				want = "X" + want[1:]
				err = os.WriteFile(dst, []byte(want), 0600)
			case "truncate":
				want = want[:2]
				err = os.Truncate(dst, 2)
			case "rename":
				err = os.Rename(dst, dst+".user")
				dst += ".user"
			}
			if err != nil {
				t.Fatal(err)
			}
			e, err = Open(state, downloads)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			got := e.jobs[testID]
			if got == nil || got.record.Phase != "needs_source" || got.record.Published || got.bytes != 0 ||
				got.record.Has(0) || got.record.PublishName != "" {
				t.Fatalf("unsafe recovery: %+v", got)
			}
			if _, err := os.Lstat(part); !os.IsNotExist(err) {
				t.Fatal("still linked", err)
			}
			f, err := openPart(r.SaveDir, part, false)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if _, err := f.WriteString("new transfer"); err != nil {
				t.Fatal(err)
			}
			if data, err := os.ReadFile(dst); err != nil || string(data) != want {
				t.Fatal("user file changed", string(data), err)
			}
		})
	}
}

func TestPublicationRejectsSwapAfterVerification(t *testing.T) {
	for _, change := range []string{"replace", "mutate", "directory"} {
		t.Run(change, func(t *testing.T) {
			e := testEngine(t)
			j, part, dst := stagePublication(t, e)
			outside := t.TempDir()
			e.save = func(r *checkpoint.Record, f *os.File) error {
				if err := e.store.Save(r, f); err != nil {
					return err
				}
				if r.PublishName != "" && !r.Published {
					switch change {
					case "replace":
						if err := os.Rename(part, part+".old"); err != nil {
							return err
						}
						return os.WriteFile(part, []byte("unverified bytes!"), 0600)
					case "mutate":
						if err := os.WriteFile(part, []byte("unverified bytes!"), 0600); err != nil {
							return err
						}
						return os.Chtimes(part, time.Unix(1, 0), time.Unix(1, 0))
					default:
						dir := filepath.Dir(dst)
						if err := os.Rename(dir, dir+".old"); err != nil {
							return err
						}
						return os.Symlink(outside, dir)
					}
				}
				return nil
			}
			failure := e.publish(e.ctx, j, j.record.Digest)
			if failure == nil || failure.Code != "IO" || j.record.Published {
				t.Fatal("published changed part", failure)
			}
			if _, err := os.Lstat(dst); !errors.Is(err, fs.ErrNotExist) {
				t.Fatal("unexpected destination", err)
			}
			records, err := e.store.Load()
			if err != nil || len(records) != 1 || records[0].PublishName == "" {
				t.Fatal("lost intent", err)
			}
		})
	}
}

func TestRecoveryRetainsPrivateVerifiedPart(t *testing.T) {
	e := testEngine(t)
	j, part, _ := stagePublication(t, e)
	r := j.record
	r.Mode, r.ETag, r.PublishName = "range", `"v"`, r.Spec.FileName
	r.Mark(0)
	if published, err := e.recoverPublication(t.Context(), &r); published || err != nil || !r.Has(0) {
		t.Fatal(published, err, r)
	}
	if _, err := os.Stat(part); err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryRejectsDestinationSwapDuringSync(t *testing.T) {
	e := testEngine(t)
	j, part, dst := stagePublication(t, e)
	j.record.PublishName = j.record.Spec.FileName
	if err := os.Link(part, dst); err != nil {
		t.Fatal(err)
	}
	e.syncPublication = func(string, string, bool) error {
		if err := os.Rename(dst, dst+".old"); err != nil {
			return err
		}
		return os.WriteFile(dst, []byte(publicationData), 0600)
	}
	if published, err := e.recoverPublication(t.Context(), &j.record); published || err == nil {
		t.Fatal("accepted a different target after hashing", published, err)
	}
	if _, err := os.Stat(part); err != nil {
		t.Fatal("lost staging on inspection failure", err)
	}
}
