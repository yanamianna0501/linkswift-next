package reveal

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDiscreteArgumentsAndFileChecks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a & b, $.txt")
	for _, tc := range []struct {
		os, name string
		args     []string
	}{
		{"linux", "xdg-open", []string{filepath.Dir(path)}}, {"darwin", "open", []string{"-R", path}}, {"windows", "explorer.exe", []string{"/select," + path}},
	} {
		name, args, err := command(tc.os, path)
		if err != nil || name != tc.name || !slices.Equal(args, tc.args) {
			t.Fatal(name, args, err)
		}
	}
	calls := 0
	runner := func(context.Context, string, ...string) error { calls++; return nil }
	for _, bad := range []string{"", "relative", path, filepath.Dir(path)} {
		if Show(t.Context(), bad, runner) == nil {
			t.Fatal(bad)
		}
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := Show(t.Context(), path, runner); err != nil || calls != 1 {
		t.Fatal(calls, err)
	}
}
