package queue

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestProtectedDestinationsBeforeCreation(t *testing.T) {
	output := t.TempDir()
	state := filepath.Join(output, "state")
	e, err := Open(state, output)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	source := ipc.Source{URL: "https://example.test"}
	deny := func(root, relative, name string) {
		t.Helper()
		spec := ipc.Spec{JobID: testID, SaveDir: root, RelativePath: relative, FileName: name, ConflictPolicy: ipc.Overwrite}
		if j, code := e.submit(spec, source); code != "DENIED" || j != nil {
			t.Fatalf("accepted reserved destination %+v: %s", spec, code)
		}
	}
	deny(state, "", "config.json")
	deny("", "state/nested", ".lock")
	deny("", "", "state")
	deny(filepath.Dir(output), "", filepath.Base(output))
	deny("", "", partsDirectory)
	deny(output, "other/"+partsDirectory, "data")
	deny(e.stagingRoot.path, "", "part")
	deny(filepath.Join(e.stagingRoot.path, e.stateKey), "", "part")
	deny(filepath.Join(state, "new"), "", testID+".json")
	if runtime.GOOS != "windows" {
		for _, target := range []string{state, e.stagingRoot.path} {
			alias := filepath.Join(t.TempDir(), "alias")
			if err := os.Symlink(target, alias); err != nil {
				t.Fatal(err)
			}
			deny(alias, "new", "config.json")
			deny(filepath.Join(alias, "new"), "", "config.json")
		}
		if err := os.Symlink(filepath.Join(state, "config.json"), filepath.Join(output, "link")); err != nil {
			t.Fatal(err)
		}
		deny("", "", "link")
	}
	for _, path := range []string{filepath.Join(state, "new"), filepath.Join(state, "nested"), filepath.Join(e.stagingRoot.path, "new"), filepath.Join(output, "other"), filepath.Join(state, testID+".json")} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("unexpected side effect at %s: %v", path, err)
		}
	}
	if err := e.checkTarget(filepath.Join(output, "state-other"), "config.json"); err != nil {
		t.Fatal("rejected sibling", err)
	}
}

func TestCanonicalStateAndStaging(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires privileges")
	}
	root := t.TempDir()
	state, output := filepath.Join(root, "state"), filepath.Join(root, "downloads")
	for _, dir := range []string{state, output} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(dir, dir+"-link"); err != nil {
			t.Fatal(err)
		}
	}
	e, err := Open(state+"-link", output+"-link")
	if err != nil {
		t.Fatal(err)
	}
	for path, dir := range map[string]protectedDir{state: e.stateRoot, filepath.Join(output, partsDirectory): e.stagingRoot} {
		want, err := filepath.EvalSymlinks(path)
		if err != nil || dir.path != want {
			t.Fatalf("canonical path %s, want %s: %v", dir.path, want, err)
		}
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{state + "-link", filepath.Join(state, "child"), filepath.Join(output, partsDirectory)} {
		if engine, err := Open(state, dir); err == nil {
			engine.Close()
			t.Fatalf("allowed output %s", dir)
		}
	}
}

func TestRecoveryAndResumeRespectPolicy(t *testing.T) {
	e := testEngine(t)
	if err := e.recover(paused(testID, e.stateRoot.path)); !errors.Is(err, errReserved) {
		t.Fatal("recovered unsafe destination", err)
	}
	j := newJob(paused(testID, e.output), 1)
	for _, src := range []ipc.Source{
		{URL: "http://127.0.0.1"},
		{URL: "https://public.test", Mirrors: []string{"http://10.0.0.1"}},
	} {
		if code := e.resume(j, src); code != "DENIED" {
			t.Fatal(code)
		}
	}
}

func TestCommitRechecksProtectedDirectories(t *testing.T) {
	output := t.TempDir()
	state := filepath.Join(output, "state")
	e, err := Open(state, output)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	r := checkpoint.Record{SaveDir: e.output, Spec: ipc.Spec{JobID: testID, ConflictPolicy: ipc.Overwrite}, MovePending: true}
	part, err := e.partPath(&r, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(part, []byte("attacker"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{e.stateRoot.path, e.stagingRoot.path, filepath.Dir(part)} {
		dst := filepath.Join(dir, "config.json")
		if err := os.WriteFile(dst, []byte("original"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := e.publishCandidate(&r, part, dst); !errors.Is(err, errReserved) {
			t.Fatalf("commit to %s: %v", dir, err)
		}
		if b, err := os.ReadFile(dst); err != nil || string(b) != "original" {
			t.Fatal(string(b), err)
		}
	}
}
