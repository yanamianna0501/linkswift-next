// Package checkpoint persists credential-free download state.
package checkpoint

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

type Record struct {
	Spec ipc.Spec
	// SaveDir is the resolved host directory, including when Spec.SaveDir was omitted.
	SaveDir     string
	Phase       string
	Mode        string
	Size        int64
	ETag        string
	Generation  uint64
	SequenceEnd ipc.UInt
	Bitmap      []byte
	Digest      string
	Error       string
	PublishName string
	// MovePending records an exclusive rename intent before the staging file is moved.
	MovePending bool `json:",omitempty"`
	// Once set, the completed destination was synced before staging removal.
	Published bool
}

func (r *Record) Has(index int64) bool {
	return index >= 0 && index/8 < int64(len(r.Bitmap)) && r.Bitmap[index/8]&(1<<uint(index%8)) != 0
}

func (r *Record) Mark(index int64) {
	if extra := index/8 + 1 - int64(len(r.Bitmap)); extra > 0 {
		r.Bitmap = append(r.Bitmap, make([]byte, extra)...)
	}
	r.Bitmap[index/8] |= 1 << uint(index%8)
}

func (r *Record) Unmark(index int64) {
	if index/8 < int64(len(r.Bitmap)) {
		r.Bitmap[index/8] &^= 1 << uint(index%8)
	}
}

type Store struct {
	dir  string
	lock *os.File
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := lockDirectory(dir)
	if err != nil {
		return nil, err
	}
	return &Store{dir: dir, lock: lock}, nil
}

func (s *Store) Close() error { return s.lock.Close() }

var jobFile = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$`)

func (s *Store) Load() ([]Record, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	var records []Record
	for _, entry := range entries {
		if !jobFile.MatchString(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(s.dir, entry.Name()))
		if err != nil {
			return nil, err
		}
		var record Record
		err = json.Unmarshal(data, &record)
		maxBitmap := (fetch.Count(record.Size) + 7) / 8
		if err != nil || record.Spec.JobID+".json" != entry.Name() ||
			record.Size < -1 || record.SequenceEnd < 0 || int64(len(record.Bitmap)) > maxBitmap ||
			!ipc.ValidBasename(record.Spec.FileName) ||
			(record.SaveDir != "" && (!ipc.ValidSaveDir(record.SaveDir) || !filepath.IsAbs(record.SaveDir))) ||
			(record.Spec.SaveDir != "" && !ipc.ValidSaveDir(record.Spec.SaveDir)) ||
			(record.Spec.RelativePath != "" && !ipc.ValidRelativePath(record.Spec.RelativePath)) ||
			(record.PublishName != "" && !ipc.ValidBasename(record.PublishName)) {
			return nil, errors.New("invalid checkpoint")
		}
		records = append(records, record)
	}
	return records, nil
}

func (s *Store) Save(record *Record, part *os.File) error {
	if part != nil {
		if err := part.Sync(); err != nil {
			return err
		}
	}
	file, err := os.CreateTemp(s.dir, ".checkpoint-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(record)
	if err == nil {
		err = file.Sync()
	}
	err = errors.Join(err, file.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(file.Name(), filepath.Join(s.dir, record.Spec.JobID+".json")); err != nil {
		return err
	}
	return SyncDir(s.dir)
}

// RemovePart is idempotent, including recovery after an interrupted cleanup.
func RemovePart(path string) error {
	err := os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return SyncDir(filepath.Dir(path))
}
