package queue

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestWindowsJunction(t *testing.T) {
	e := testEngine(t)
	outside := t.TempDir()
	link := filepath.Join(e.output, "junction")
	if data, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", link, outside).CombinedOutput(); err != nil {
		t.Fatalf("junction: %s %v", data, err)
	}
	defer os.Remove(link)
	if _, err := destinationDir(e.output, "junction/child", true); err == nil {
		t.Fatal("followed junction")
	}
	if _, err := os.Stat(filepath.Join(outside, "child")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
