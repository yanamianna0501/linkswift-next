package queue

import (
	"os"
	"path/filepath"
	"syscall"
)

const linkTrap = 471 // linkat

func (p *publication) replace(name string) error {
	return relativeOp(488, p.src.Fd(), p.dst.Fd(), 0, filepath.Base(p.part), name)
}

func moveExclusive(src, dst string) error {
	cwd := -2
	return moveAt(uintptr(cwd), uintptr(cwd), src, dst)
}

func moveAt(from, to uintptr, src, dst string) error {
	// renameatx_np, AT_FDCWD, RENAME_EXCL from the Darwin SDK.
	return relativeOp(488, from, to, 4, src, dst)
}

func (p *publication) linkAt(base, name string) error {
	return relativeOp(linkTrap, p.src.Fd(), p.dst.Fd(), 0, base, name)
}

func unchangedSource(before, after os.FileInfo) bool {
	old, current := before.Sys().(*syscall.Stat_t), after.Sys().(*syscall.Stat_t)
	return current.Nlink == 1 && old.Ctimespec == current.Ctimespec
}
