package queue

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
	"unsafe"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
)

func unsupportedLink(err error) bool {
	const (
		invalidFunction  syscall.Errno = 1
		notSameDevice    syscall.Errno = 17
		notSupported     syscall.Errno = 50
		invalidParameter syscall.Errno = 87
	)
	return errors.Is(err, invalidFunction) || errors.Is(err, notSameDevice) ||
		errors.Is(err, notSupported) || errors.Is(err, invalidParameter) ||
		errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.EPERM)
}

func moveExclusive(src, dst string) error { return checkpoint.MoveExclusive(src, dst) }

func safeDir(info os.FileInfo) bool {
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && info.IsDir() && data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}

// The native rename is relative to the pinned destination directory and
// addresses the source by handle. ReplaceIfExists is opt-in.
func (p *publication) link(string) error { return errors.ErrUnsupported }

var setFileInfo = syscall.NewLazyDLL("ntdll.dll").NewProc("NtSetInformationFile")

func (p *publication) move(name string) error    { return p.rename(name, false) }
func (p *publication) replace(name string) error { return p.rename(name, true) }
func (p *publication) rename(name string, replace bool) error {
	path, err := syscall.UTF16PtrFromString(p.part)
	if err != nil {
		return err
	}
	const deleteAccess = 0x10000
	h, err := syscall.CreateFile(path, deleteAccess|syscall.GENERIC_READ, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(h), p.part)
	defer file.Close()
	if err := checkPrivateFile(p.verified, file); err != nil {
		return err
	}
	target, err := syscall.UTF16FromString(name)
	if err != nil || len(target) > 256 {
		return fs.ErrInvalid
	}
	var rename struct {
		replace uint32
		root    syscall.Handle
		size    uint32
		name    [256]uint16
	}
	if replace {
		rename.replace = 1
	}
	rename.root = syscall.Handle(p.dst.Fd())
	rename.size = uint32(len(target)-1) * 2
	copy(rename.name[:], target)
	var iosb [2]uintptr
	const fileRenameInformation = 10
	status, _, _ := setFileInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&iosb[0])), uintptr(unsafe.Pointer(&rename)), unsafe.Offsetof(rename.name)+uintptr(rename.size), fileRenameInformation)
	if uint32(status) == 0xc0000035 {
		return fs.ErrExist
	}
	if status != 0 {
		return syscall.Errno(status)
	}
	return nil
}

func unchangedSource(_, after os.FileInfo) bool {
	data, ok := after.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
