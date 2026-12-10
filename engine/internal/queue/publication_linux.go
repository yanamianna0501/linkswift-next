package queue

import (
	"errors"
	"runtime"
)

func moveExclusive(src, dst string) error {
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
	return renameAtExclusive(trap, -100, 1, src, dst) // AT_FDCWD, RENAME_NOREPLACE
}
