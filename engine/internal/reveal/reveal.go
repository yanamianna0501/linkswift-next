// Package reveal invokes the platform file manager for a published file.
package reveal

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

type Runner func(context.Context, string, ...string) error

func command(platform, path string) (string, []string, error) {
	switch platform {
	case "darwin":
		return "open", []string{"-R", path}, nil
	case "windows":
		return "explorer.exe", []string{"/select," + path}, nil
	case "linux":
		return "xdg-open", []string{filepath.Dir(path)}, nil
	default:
		return "", nil, errors.ErrUnsupported
	}
}

func Show(ctx context.Context, path string, run Runner) error {
	if !filepath.IsAbs(path) {
		return fs.ErrInvalid
	}
	entry, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !entry.Mode().IsRegular() {
		return fs.ErrInvalid
	}
	name, args, err := command(runtime.GOOS, path)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if run == nil {
		return exec.CommandContext(ctx, name, args...).Run()
	}
	return run(ctx, name, args...)
}
