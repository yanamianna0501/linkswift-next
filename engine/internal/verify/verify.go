// Package verify hashes staging data and publishes a collision-free filename.
package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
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
	if collision == 0 {
		return name
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	if stem == "" || len(ext) > 32 {
		stem, ext = name, ""
	}
	suffix := " (" + strconv.Itoa(collision) + ")" + ext
	limit := min(len(stem), 255-len(suffix))
	for limit < len(stem) && !utf8.RuneStart(stem[limit]) {
		limit--
	}
	return stem[:limit] + suffix
}

func Linked(part, destination string) bool {
	staged, err := os.Lstat(part)
	if err != nil || !staged.Mode().IsRegular() {
		return false
	}
	target, err := os.Lstat(destination)
	return err == nil && os.SameFile(staged, target)
}
