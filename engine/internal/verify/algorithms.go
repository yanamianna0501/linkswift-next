package verify

import (
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"hash"
	"slices"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

var ErrUnavailable = errors.New("hash algorithm unavailable")

// FIPS-only implementations can reject Write or panic on Sum, including
// for an empty input. Probe the complete operation before advertising it.
func available(newHash func() hash.Hash) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	h := newHash()
	n, err := h.Write([]byte{0})
	return err == nil && n == 1 && len(h.Sum(nil)) == h.Size()
}

var algorithms = func() map[ipc.HashAlgorithm]func() hash.Hash {
	m := map[ipc.HashAlgorithm]func() hash.Hash{"sha256": sha256.New, "md5": md5.New, "sha1": sha1.New}
	for name, newHash := range m {
		if !available(newHash) {
			delete(m, name)
		}
	}
	return m
}()

func Algorithms() []string {
	return slices.DeleteFunc([]string{"sha256", "md5", "sha1"}, func(name string) bool { return algorithms[ipc.HashAlgorithm(name)] == nil })
}

// Every job computes a SHA-256 publication digest, even with an extra hash.
func Supports(expected *ipc.ExpectedHash) bool {
	return algorithms["sha256"] != nil && (expected == nil || algorithms[expected.Algorithm] != nil)
}
