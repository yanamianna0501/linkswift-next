// Package picker opens the platform's native folder dialog.
package picker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

type Picker interface {
	// Pick returns an empty path on cancellation.
	Pick(ctx context.Context, initialDir, title string) (string, error)
}

type System struct {
	run func(*exec.Cmd) ([]byte, error)
}

func (s System) output(cmd *exec.Cmd) ([]byte, error) {
	if s.run != nil {
		return s.run(cmd)
	}
	return cmd.Output()
}

// Select handles the common input and output rules for all picker implementations.
func Select(ctx context.Context, picker Picker, initialDir, title string) (string, error) {
	if initialDir != "" {
		dir, err := filepath.Abs(initialDir)
		initialDir = ""
		if err == nil {
			if info, err := os.Stat(dir); err == nil && info.IsDir() {
				initialDir = dir
			}
		}
	}
	path, err := picker.Pick(ctx, initialDir, title)
	if err != nil || path == "" {
		return "", err
	}
	if !filepath.IsAbs(path) || !ipc.ValidSaveDir(path) || !ipc.ValidSaveDir(filepath.Clean(path)) {
		return "", errors.New("folder picker returned an invalid directory")
	}
	return filepath.Clean(path), nil
}

func outputPath(output []byte) string {
	return strings.TrimSuffix(strings.TrimSuffix(string(output), "\n"), "\r")
}
