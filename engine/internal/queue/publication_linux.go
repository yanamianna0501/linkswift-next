package queue

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
)

const linkTrap = syscall.SYS_LINKAT

func (p *publication) replace(name string) error {
	return syscall.Renameat(int(p.src.Fd()), filepath.Base(p.part), int(p.dst.Fd()), name)
}

func moveExclusive(src, dst string) error {
	cwd := -100
	return moveAt(uintptr(cwd), uintptr(cwd), src, dst)
}

func moveAt(from, to uintptr, src, dst string) error {
	// Linux renameat2 syscall numbers, including architectures where syscall
	// does not expose SYS_RENAMEAT2. The kernel checks RENAME_NOREPLACE atomically.
	var trap uintptr
	switch runtime.GOARCH {
	case "386":
		trap = 353
	case "amd64":
		trap = 316
	case "arm":
		trap = 382
	case "arm64", "loong64", "riscv64":
		trap = 276
	case "mips", "mipsle":
		trap = 4351
	case "mips64", "mips64le":
		trap = 5311
	case "ppc64", "ppc64le":
		trap = 357
	case "s390x":
		trap = 347
	default:
		return errors.ErrUnsupported
	}
	return relativeOp(trap, from, to, 1, src, dst) // AT_FDCWD, RENAME_NOREPLACE
}

// Link the verified descriptor itself. AT_EMPTY_PATH may require a
// capability, so use the kernel's descriptor link on unprivileged hosts.
func (p *publication) linkAt(base, name string) error {
	if p.file == nil {
		return relativeOp(linkTrap, p.src.Fd(), p.dst.Fd(), 0, base, name)
	}
	const atEmptyPath = 0x1000
	const atSymlinkFollow = 0x400
	err := relativeOp(linkTrap, p.file.Fd(), p.dst.Fd(), atEmptyPath, "", name)
	if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EINVAL) {
		path := "/proc/self/fd/" + strconv.FormatUint(uint64(p.file.Fd()), 10)
		return relativeOp(linkTrap, p.src.Fd(), p.dst.Fd(), atSymlinkFollow, path, name)
	}
	return err
}

func unchangedSource(before, after os.FileInfo) bool {
	old, current := before.Sys().(*syscall.Stat_t), after.Sys().(*syscall.Stat_t)
	return current.Nlink == 1 && old.Ctim == current.Ctim
}
