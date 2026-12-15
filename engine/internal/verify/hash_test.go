package verify

import (
	"bytes"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestIncrementalMultiHashOnePass(t *testing.T) {
	data := bytes.Repeat([]byte("abc"), 100000)
	sha := fmt.Sprintf("%x", sha256.Sum256(data))
	for _, h := range []ipc.ExpectedHash{
		{Algorithm: "md5", Value: fmt.Sprintf("%x", md5.Sum(data))},
		{Algorithm: "sha1", Value: fmt.Sprintf("%x", sha1.Sum(data))},
		{Algorithm: "sha256", Value: sha},
	} {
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
