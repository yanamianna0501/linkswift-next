// Package verify hashes staging data and publishes a collision-free filename.
package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
)

func SHA256(ctx context.Context, file *os.File, size int64) (string, error) {
	hash := sha256.New()
	reader := io.NewSectionReader(file, 0, size)
	buf := make([]byte, fetch.BufferSize)
	var read int64
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, err := reader.Read(buf)
		hash.Write(buf[:n])
		read += int64(n)
		if err == io.EOF && read == size {
			return hex.EncodeToString(hash.Sum(nil)), nil
		}
		if err != nil {
			return "", err
		}
	}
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

// MatchesFile confirms a moved publication after a crash interrupted its checkpoint.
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
	return actual == digest, err
}
