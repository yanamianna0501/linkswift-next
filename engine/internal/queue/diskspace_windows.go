package queue

import (
	"os"
	"syscall"
	"unsafe"
)

var diskSpace = syscall.NewLazyDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW")

func freeBytes(dir string) (uint64, error) {
	path, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return 0, err
	}
	var available uint64
	ok, _, err := diskSpace.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&available)), 0, 0)
	if ok == 0 {
		return 0, err
	}
	return available, nil
}

// Only grant credit for data read back and verified on the open handle.
// The logical EOF may include arbitrarily large sparse holes.
func allocatedBytes(_ os.FileInfo, trusted int64) int64 { return trusted }
