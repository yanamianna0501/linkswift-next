package checkpoint

import (
	"context"
	"crypto/sha256"
	"io"
	"slices"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

type Chunk struct {
	Index  int64
	SHA256 [sha256.Size]byte
}

func (r *Record) validDigests(count int64) bool {
	slots := int64(len(r.ChunkDigests)) / sha256.Size
	return len(r.ChunkDigests)%sha256.Size == 0 && slots <= min(count, int64(len(r.Bitmap))*8)
}

func (r *Record) ClearChunks() {
	r.Bitmap, r.ChunkDigests = nil, nil
}

// Copy both slices before a transaction so readers see the previous snapshot.
func (r Record) WithChunks(chunks []Chunk) Record {
	r.Bitmap = slices.Clone(r.Bitmap)
	length := int64(len(r.ChunkDigests))
	for _, c := range chunks {
		length = max(length, (c.Index+1)*sha256.Size)
	}
	digests := make([]byte, length)
	copy(digests, r.ChunkDigests)
	r.ChunkDigests = digests
	for _, c := range chunks {
		r.Mark(c.Index)
		copy(digests[c.Index*sha256.Size:], c.SHA256[:])
	}
	return r
}

// Forget is called only on private checkpoint copies.
func (r *Record) Forget(index int64) {
	r.Bitmap[index/8] &^= 1 << uint(index%8)
	if end := (index + 1) * sha256.Size; end <= int64(len(r.ChunkDigests)) {
		clear(r.ChunkDigests[end-sha256.Size : end])
	}
}

// Verified returns only chunks whose bytes still match the original download.
// Legacy bits without a stored digest can never establish integrity.
func (r Record) Verified(ctx context.Context, file io.ReaderAt) (Record, int64, error) {
	if len(r.ChunkDigests) == 0 {
		r.ClearChunks()
		return r, 0, nil
	}
	r = r.WithChunks(nil)
	buf := make([]byte, fetch.BufferSize)
	var trusted int64
	for i := int64(0); i < int64(len(r.Bitmap))*8; i++ {
		if !r.Has(i) {
			continue
		}
		start, end := fetch.Bounds(i, r.Size)
		offset := i * sha256.Size
		if offset+sha256.Size <= int64(len(r.ChunkDigests)) {
			sum, err := verify.SHA256Range(ctx, file, buf, start, end+1)
			if err != nil {
				return Record{}, 0, err
			}
			if sum == [sha256.Size]byte(r.ChunkDigests[offset:]) {
				trusted += end - start + 1
				continue
			}
		}
		r.Forget(i)
	}
	if trusted == 0 {
		r.ClearChunks()
	}
	return r, trusted, nil
}
