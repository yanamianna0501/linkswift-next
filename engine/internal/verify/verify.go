// Package verify hashes staging data and publishes a collision-free filename.
package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
)

// readPrefix extends the same SHA-256 state in file order, never crossing a
// hole in a partially downloaded file.
func readPrefix(ctx context.Context, file io.ReaderAt, h hash.Hash, buf []byte, start, end int64) error {
	if end < start {
		return errors.New("verification prefix regressed")
	}
	for start < end {
		if err := ctx.Err(); err != nil {
			return err
		}
		block := buf[:min(int64(len(buf)), end-start)]
		n, err := file.ReadAt(block, start)
		if err != nil && !(err == io.EOF && n == len(block)) {
			return err
		}
		if n != len(block) {
			return io.ErrUnexpectedEOF
		}
		h.Write(block)
		start += int64(n)
	}
	return ctx.Err()
}

func SHA256(ctx context.Context, file *os.File, size int64) (string, error) {
	h := sha256.New()
	if err := readPrefix(ctx, file, h, make([]byte, fetch.BufferSize), 0, size); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func Candidate(name string, collision int) string {
	if collision == 0 && len(name) <= 255 {
		return name
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	if stem == "" || len(ext) > 32 {
		stem, ext = name, ""
	}
	suffix := ext
	if collision != 0 {
		suffix = " (" + strconv.Itoa(collision) + ")" + ext
	}
	limit := min(len(stem), 255-len(suffix))
	for limit < len(stem) && !utf8.RuneStart(stem[limit]) {
		limit--
	}
	return stem[:limit] + suffix
}

func Linked(part, destination string) (bool, error) {
	staged, err := os.Lstat(part)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !staged.Mode().IsRegular() {
		return false, errors.New("invalid staging file")
	}
	target, err := os.Lstat(destination)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return os.SameFile(staged, target), nil
}

// MatchesFile confirms a linked or moved publication after a crash interrupted its checkpoint.
func MatchesFile(ctx context.Context, path string, size int64, digest string) (bool, error) {
	entry, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if digest == "" || !entry.Mode().IsRegular() || entry.Size() != size {
		return false, nil
	}
	file, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return false, err
	}
	if !os.SameFile(entry, opened) || opened.Size() != size {
		return false, nil
	}
	actual, err := SHA256(ctx, file, size)
	if err != nil || actual != digest {
		return false, err
	}
	// A rename or truncation during hashing also invalidates recovery.
	after, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil && os.SameFile(opened, after) && after.Size() == size &&
		after.ModTime().Equal(opened.ModTime()), err
}
