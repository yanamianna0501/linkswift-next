package checkpoint

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockDirectory(dir string) (*os.File, error) {
	file, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	var position syscall.Overlapped
	const exclusive, noWait = 2, 1
	result, _, err := lockFileEx.Call(file.Fd(), exclusive|noWait, 0, 1, 0, uintptr(unsafe.Pointer(&position)))
	if result == 0 {
		file.Close()
		return nil, err
	}
	return file, nil
}

// Windows does not expose fsync for directory handles through os.File.
func SyncDir(string) error { return nil }
