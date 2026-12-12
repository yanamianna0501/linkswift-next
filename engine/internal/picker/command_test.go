//go:build darwin || windows

package picker

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"slices"
	"testing"
)

func TestNativeCommand(t *testing.T) {
	const title, dir = "下载 – 'quoted'", "目录 with spaces"
	for _, tc := range []struct {
		out string
		err error
	}{{dir + "\r\n", nil}, {"\n", nil}, {"", context.Canceled}, {"", errors.New("subprocess")}} {
		sys := System{run: func(c *exec.Cmd) ([]byte, error) {
			if runtime.GOOS == "windows" {
				if !slices.Contains(c.Env, "LINKSWIFT_PICKER_DIR="+dir) || !slices.Contains(c.Env, "LINKSWIFT_PICKER_TITLE="+title) || !slices.Contains(c.Args, "-STA") {
					t.Fatal(c.Args)
				}
			} else if !slices.Equal(c.Args, []string{"/usr/bin/osascript", "-e", chooseFolder, "--", title, dir}) {
				t.Fatal(c.Args)
			}
			return []byte(tc.out), tc.err
		}}
		got, err := sys.Pick(t.Context(), dir, title)
		if !errors.Is(err, tc.err) || got != outputPath([]byte(tc.out)) {
			t.Fatal(got, err)
		}
	}
}
