// Package picker opens the platform's native folder dialog.
package picker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

type Picker interface {
	// Pick returns an empty path on cancellation.
	Pick(ctx context.Context, initialDir, title string) (string, error)
}

type System struct{}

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
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return "", errors.New("folder picker returned an invalid directory")
	}
	return filepath.Clean(path), nil
}

func outputPath(output []byte) string {
	return strings.TrimSuffix(strings.TrimSuffix(string(output), "\n"), "\r")
}
