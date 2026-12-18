package verify

import (
	"bytes"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestIncrementalMultiHashOnePass(t *testing.T) {
	data := bytes.Repeat([]byte("abc"), 100000)
	sha := fmt.Sprintf("%x", sha256.Sum256(data))
	hashes := []ipc.ExpectedHash{{Algorithm: "sha256", Value: sha}}
	if Supports(&ipc.ExpectedHash{Algorithm: "md5"}) {
		hashes = append(hashes, ipc.ExpectedHash{Algorithm: "md5", Value: fmt.Sprintf("%x", md5.Sum(data))})
	}
	if Supports(&ipc.ExpectedHash{Algorithm: "sha1"}) {
		hashes = append(hashes, ipc.ExpectedHash{Algorithm: "sha1", Value: fmt.Sprintf("%x", sha1.Sum(data))})
	}
	for _, h := range hashes {
		for _, mismatch := range []bool{false, true} {
			if mismatch {
				h.Value = "wrong"
			}
			r := &observedReader{Reader: bytes.NewReader(data), started: make(chan struct{})}
			p := StartHash(t.Context(), r, &h)
			p.Advance(1024)
			<-r.started
			got, err := p.Finish(int64(len(data)))
			p.Close()
			if errors.Is(err, ErrMismatch) != mismatch || got != sha || r.offset != int64(len(data)) {
				t.Fatal(h, got, err, r.offset)
			}
		}
	}
}

type brokenHash struct {
	hash.Hash
	err error
}

func (h brokenHash) Write(p []byte) (int, error) { return 0, h.err }

func TestHashWriteAndCapabilityFailures(t *testing.T) {
	fault := errors.New("hash disabled")
	for _, tc := range []struct{ write, want error }{{fault, fault}, {nil, io.ErrShortWrite}} {
		h := brokenHash{sha256.New(), tc.write}
		err := readPrefix(t.Context(), bytes.NewReader([]byte{1}), h, make([]byte, 1), 0, 1)
		if !errors.Is(err, tc.want) || available(func() hash.Hash { return h }) {
			t.Fatal(err)
		}
	}
	if available(func() hash.Hash { panic("unavailable") }) {
		t.Fatal("accepted panicking constructor")
	}
	for _, name := range []ipc.HashAlgorithm{"unknown", "md5", "sha1"} {
		expected := &ipc.ExpectedHash{Algorithm: name}
		if Supports(expected) {
			continue
		}
		for _, data := range [][]byte{nil, []byte("abc")} {
			p := StartHash(t.Context(), bytes.NewReader(data), expected)
			sum, err := p.Finish(int64(len(data)))
			p.Close()
			if !errors.Is(err, ErrUnavailable) || sum != "" {
				t.Fatal(name, sum, err)
			}
		}
	}
}
