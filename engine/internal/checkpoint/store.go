// Package checkpoint persists credential-free download state.
package checkpoint

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

type Record struct {
	Spec ipc.Spec
	// A live override keeps the submitted spec immutable for idempotent submit.
	Priority        ipc.JobPriority `json:",omitempty"`
	SkippedExisting bool            `json:",omitempty"`
	// SaveDir is the resolved host directory, including when Spec.SaveDir was omitted.
	SaveDir      string
	Phase        string
	Mode         string
	Size         int64
	ETag         string
	LastModified string `json:",omitempty"`
	ResourceKey  string `json:",omitempty"`
	Generation   uint64
	SequenceEnd  ipc.UInt
	Bitmap       []byte
	ChunkDigests []byte `json:",omitempty"` // packed SHA-256 slots indexed like Bitmap
	Digest       string
	Error        string
	PublishName  string
	// MovePending records a rename intent before the staging file is moved.
	MovePending bool `json:",omitempty"`
	// Once set, the completed destination was synced before staging removal.
	Published  bool
	FinishedAt int64 `json:",omitempty"`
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

type Store struct {
	dir      string
	lock     *os.File
	syncFile func(*os.File) error
	replace  func(string, string) error
	syncDir  func(string) error
	remove   func(string) error
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := lockDirectory(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, lock: lock, syncFile: (*os.File).Sync, replace: replaceFile, syncDir: SyncDir, remove: os.Remove}
	if err := s.cleanTemps(); err != nil {
		lock.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) cleanTemps() error {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasPrefix(entry.Name(), ".checkpoint-") {
			if err := s.remove(filepath.Join(s.dir, entry.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
	}
	return nil
}

func (s *Store) Close() error { return s.lock.Close() }

var jobFile = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$`)

func (r *Record) valid(name string) bool {
	count := fetch.Count(r.Size)
	if !r.validDigests(count) || !r.Spec.ValidOptions() || r.Priority != "" && !r.Priority.Valid() ||
		r.SkippedExisting && (!r.Published || r.Spec.ConflictPolicy != ipc.Skip || r.PublishName != r.Spec.FileName) ||
		r.Spec.JobID+".json" != name || r.Size < -1 || r.SequenceEnd < 0 ||
		!ipc.ValidState(r.Phase, r.Mode, r.Error) || !ipc.ValidBasename(r.Spec.FileName) ||
		(r.SaveDir != "" && (!ipc.ValidSaveDir(r.SaveDir) || !filepath.IsAbs(r.SaveDir))) ||
		(r.Spec.SaveDir != "" && (!ipc.ValidSaveDir(r.Spec.SaveDir) || !filepath.IsAbs(r.Spec.SaveDir))) ||
		(r.Spec.RelativePath != "" && !ipc.ValidRelativePath(r.Spec.RelativePath)) ||
		(r.Spec.ExpectedBytes != nil && r.Size >= 0 && r.Size != int64(*r.Spec.ExpectedBytes)) ||
		(r.Spec.ExpectedSHA256 != nil && !ipc.ValidDigest(*r.Spec.ExpectedSHA256)) ||
		(r.ResourceKey != "" && !ipc.ValidDigest(r.ResourceKey)) ||
		(r.Mode == "range" && r.Size < 0) ||
		(r.Phase == "verifying" && r.Size < 0) ||
		(r.Phase == "canceled" && len(r.Bitmap) != 0) ||
		(r.ETag != "" && !fetch.EntityTag(r.ETag)) ||
		(len(r.Bitmap) > 0 && r.ETag == "") ||
		(r.Mode == "unknown" && (r.Phase == "downloading" || r.Phase == "verifying" || r.Phase == "completed")) ||
		(r.Mode != "range" && len(r.Bitmap) != 0) || int64(len(r.Bitmap)) > (count+7)/8 ||
		(count%8 != 0 && int64(len(r.Bitmap)) == (count+7)/8 && r.Bitmap[len(r.Bitmap)-1]>>(count%8) != 0) {
		return false
	}
	if (r.Phase == "failed" && r.Error == "") ||
		(r.Error != "" && r.Phase != "failed" && !(r.Phase == "needs_source" && r.Error == "AUTH_EXPIRED")) {
		return false
	}
	if r.Published != (r.Phase == "completed") || r.Published && r.MovePending {
		return false
	}
	if r.PublishName == "" {
		return !r.Published && !r.MovePending && r.Digest == ""
	}
	return (r.Published || r.Phase == "verifying" || r.Phase == "failed" && (r.Error == "IO" || r.Error == "DISK_FULL")) &&
		r.Size >= 0 && ipc.ValidBasename(r.PublishName) && ipc.ValidDigest(r.Digest) &&
		(r.Spec.ExpectedSHA256 == nil || *r.Spec.ExpectedSHA256 == r.Digest) &&
		(r.Spec.ExpectedHash == nil || r.Spec.ExpectedHash.Algorithm != "sha256" || r.Spec.ExpectedHash.Value == r.Digest)
}

// Load isolates malformed records. Callers serving job requests use LoadReporting
// to retain the IDs and avoid replacing unreadable checkpoints on resubmission.
func (s *Store) Load() ([]Record, error) { return s.LoadReporting(nil) }

func (s *Store) LoadReporting(invalid func(string, error)) ([]Record, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	var records []Record
	for _, entry := range entries {
		if !jobFile.MatchString(entry.Name()) {
			continue
		}
		var record Record
		err := errors.New("invalid checkpoint file")
		if entry.Type().IsRegular() {
			var data []byte
			data, err = os.ReadFile(filepath.Join(s.dir, entry.Name()))
			if err == nil {
				err = json.Unmarshal(data, &record)
				if err == nil && (!ipc.UniqueKeys(data) || !record.valid(entry.Name())) {
					err = errors.New("invalid checkpoint")
				}
			}
		}
		if err != nil {
			if invalid != nil {
				invalid(strings.TrimSuffix(entry.Name(), ".json"), err)
			}
			continue
		}
		records = append(records, record)
	}
	return records, nil
}

func (s *Store) Save(record *Record, part *os.File) (err error) {
	name := record.Spec.JobID + ".json"
	if !jobFile.MatchString(name) || !record.valid(name) {
		return errors.New("invalid checkpoint")
	}
	if part != nil {
		if err := s.syncFile(part); err != nil {
			return err
		}
	}
	return s.saveJSON(name, record)
}

func (s *Store) LoadConfig() (ipc.EngineConfig, error) {
	data, err := os.ReadFile(filepath.Join(s.dir, "config.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return ipc.EngineConfig{ConcurrencyPreset: ipc.Balanced}, nil
	}
	if err != nil {
		return ipc.EngineConfig{}, err
	}
	return ipc.DecodeConfig(data)
}

func (s *Store) SaveConfig(c ipc.EngineConfig) error {
	if !c.Valid() {
		return ipc.ErrInvalidEnvelope
	}
	return s.saveJSON("config.json", c)
}

// ErrReplaced indicates the new file is visible but its directory sync failed.
var ErrReplaced = errors.New("replacement visible, directory sync failed")

func (s *Store) saveJSON(name string, value any) (err error) {
	file, err := os.CreateTemp(s.dir, ".checkpoint-*")
	if err != nil {
		return err
	}
	replaced := false
	defer func() {
		if !replaced {
			if cleanup := s.remove(file.Name()); !errors.Is(cleanup, fs.ErrNotExist) {
				err = errors.Join(err, cleanup)
			}
		}
	}()
	err = json.NewEncoder(file).Encode(value)
	if err == nil {
		err = s.syncFile(file)
	}
	err = errors.Join(err, file.Close())
	if err != nil {
		return err
	}
	if err = s.replace(file.Name(), filepath.Join(s.dir, name)); err != nil {
		return err
	}
	replaced = true
	if err := s.syncDir(s.dir); err != nil {
		return errors.Join(ErrReplaced, err)
	}
	return nil
}

func (s *Store) Delete(id string) error {
	_, err := s.DeleteBatch([]string{id})
	return err
}

// DeleteBatch reports only durable removals. Missing files still need a
// sync, since a previous attempt may have failed after unlinking them.
func (s *Store) DeleteBatch(ids []string) (map[string]bool, error) {
	removed := make(map[string]bool, len(ids))
	var failures []error
	for _, id := range ids {
		if !jobFile.MatchString(id + ".json") {
			failures = append(failures, fmt.Errorf("invalid checkpoint name %q", id))
			continue
		}
		if err := s.remove(filepath.Join(s.dir, id+".json")); err != nil && !errors.Is(err, fs.ErrNotExist) {
			failures = append(failures, fmt.Errorf("delete checkpoint %s: %w", id, err))
			continue
		}
		removed[id] = true
	}
	if len(removed) > 0 {
		if err := s.syncDir(s.dir); err != nil {
			failures = append(failures, err)
			removed = nil
		}
	}
	return removed, errors.Join(failures...)
}

// RemovePart is idempotent, including recovery after an interrupted cleanup.
func RemovePart(dir, path string) error {
	tree, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer tree.Close()
	name, err := filepath.Rel(dir, path)
	if err != nil {
		return err
	}
	err = tree.Remove(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return SyncDir(filepath.Dir(path))
}
