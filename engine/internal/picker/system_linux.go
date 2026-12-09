package picker

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func (System) Pick(ctx context.Context, initialDir, title string) (string, error) {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		return "", errors.New("folder selection requires a graphical display (DISPLAY or WAYLAND_DISPLAY)")
	}
	for _, tool := range []string{"zenity", "kdialog", "qarma"} {
		binary, err := exec.LookPath(tool)
		if err != nil {
			continue
		}
		args := dialogArgs(tool, initialDir, title)
		var stderr bytes.Buffer
		command := exec.CommandContext(ctx, binary, args...)
		command.Stderr = &stderr
		output, err := command.Output()
		if err == nil {
			if path := outputPath(output); path != "" {
				return path, nil
			}
			return "", fmt.Errorf("%s returned no directory", tool)
		}
		var status *exec.ExitError
		diagnostic := strings.ToLower(stderr.String())
		if strings.Contains(diagnostic, "open display") || strings.Contains(diagnostic, "connect to display") {
			return "", fmt.Errorf("%s could not connect to a graphical display", tool)
		}
		if errors.As(err, &status) && status.ExitCode() == 1 && len(output) == 0 && cancelDiagnostics(stderr.String()) {
			return "", nil
		}
		return "", fmt.Errorf("%s folder dialog failed: %w", tool, err)
	}
	return "", errors.New("no folder dialog tool found (install zenity, kdialog, or qarma)")
}

func dialogArgs(tool, initialDir, title string) []string {
	var args []string
	if tool == "kdialog" {
		if initialDir == "" {
			initialDir = "."
		}
		args = []string{"--getexistingdirectory", initialDir}
	} else {
		args = []string{"--file-selection", "--directory"}
		if initialDir != "" {
			args = append(args, "--filename="+strings.TrimRight(initialDir, "/")+"/")
		}
	}
	if title != "" {
		args = append(args, "--title="+title)
	}
	return args
}

// GTK and Qt can print startup diagnostics even when the dialog worked.
func cancelDiagnostics(stderr string) bool {
	for line := range strings.SplitSeq(stderr, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.Contains(line, "Gtk-Message:") && !strings.HasPrefix(line, "QStandardPaths:") {
			return false
		}
	}
	return true
}
