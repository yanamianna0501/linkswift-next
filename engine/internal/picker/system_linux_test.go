package picker

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLinuxFolderTools(t *testing.T) {
	const title = `$(literal) "folder"`
	for _, tc := range []struct {
		name, tool, display, script, wantError string
		cancel                                 bool
	}{
		{name: "zenity selects", tool: "zenity", display: ":0", script: `printf '%s\n' "$SELECTED"`},
		{name: "kdialog cancels", tool: "kdialog", display: ":0", script: `exit 1`, cancel: true},
		{name: "qarma selects", tool: "qarma", display: ":0", script: `printf '%s\n' "$SELECTED"`},
		{name: "display inaccessible", tool: "zenity", display: ":0", script: `printf '%s\n' 'Cannot open display' >&2; exit 1`, wantError: "graphical display"},
		{name: "tool missing", display: ":0", wantError: "no folder dialog tool found"},
		{name: "display missing", wantError: "graphical display"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tools := t.TempDir()
			initial := t.TempDir()
			selected := filepath.Join(initial, "folder ending in space ")
			t.Setenv("PATH", tools)
			t.Setenv("DISPLAY", tc.display)
			t.Setenv("WAYLAND_DISPLAY", "")
			t.Setenv("SELECTED", selected)
			log := filepath.Join(t.TempDir(), "args")
			t.Setenv("ARGUMENT_LOG", log)
			if tc.tool != "" {
				script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$ARGUMENT_LOG\"\n" + tc.script + "\n"
				if err := os.WriteFile(filepath.Join(tools, tc.tool), []byte(script), 0700); err != nil {
					t.Fatal(err)
				}
			}
			path, err := Select(context.Background(), System{}, initial, title)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("picker error = %v, want %q", err, tc.wantError)
				}
				return
			}
			if err != nil || tc.cancel && path != "" || !tc.cancel && path != selected {
				t.Fatalf("picker got %q, %v", path, err)
			}
			args, err := os.ReadFile(log)
			want := "--file-selection\n--directory\n--filename=" + initial + "/\n--title=" + title + "\n"
			if tc.tool == "kdialog" {
				want = "--getexistingdirectory\n" + initial + "\n--title=" + title + "\n"
			}
			if err != nil || string(args) != want {
				t.Fatalf("dialog args = %q, want %q, error = %v", args, want, err)
			}
		})
	}
}
