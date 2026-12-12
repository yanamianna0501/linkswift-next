package verify

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestVerify(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "part")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	if digest, err := SHA256(t.Context(), f, 0); err != nil || digest != empty {
		t.Fatal(digest, err)
	}
	if _, err := SHA256(t.Context(), f, 1); err == nil {
		t.Fatal("accepted truncated file")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := SHA256(ctx, f, 0); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		size   int64
		digest string
		want   bool
	}{{0, empty, true}, {1, empty, false}, {0, strings.Repeat("0", 64), false}} {
		if got, err := MatchesFile(t.Context(), path, tc.size, tc.digest); err != nil || got != tc.want {
			t.Fatal(got, err)
		}
	}
	dst := filepath.Join(dir, "dst")
	if ok, err := Linked(path, dst); err != nil || ok {
		t.Fatal(ok, err)
	}
	if err := os.Link(path, dst); err != nil {
		t.Fatal(err)
	}
	if ok, err := Linked(path, dst); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if ok, err := Linked(path, "bad\x00path"); err == nil || ok {
		t.Fatal("lost inspection failure")
	}
	if ok, err := Linked(dir, dst); err == nil || ok {
		t.Fatal("accepted directory as staging file")
	}
}

func TestCandidate(t *testing.T) {
	for _, tc := range []struct {
		name      string
		collision int
		want      string
	}{
		{"file.tar.gz", 2, "file.tar (2).gz"}, {".hidden", 1, ".hidden (1)"},
		{"x." + strings.Repeat("z", 33), 1, "x." + strings.Repeat("z", 33) + " (1)"},
		{strings.Repeat("猫", 83) + ".txt", 9999, strings.Repeat("猫", 81) + " (9999).txt"},
		{strings.Repeat("a", 255), 0, strings.Repeat("a", 255)},
		{strings.Repeat("a", 255), 1, strings.Repeat("a", 251) + " (1)"},
	} {
		got := Candidate(tc.name, tc.collision)
		if got != tc.want || !utf8.ValidString(got) || len(got) > 255 {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}
