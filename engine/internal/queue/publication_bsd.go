//go:build dragonfly || freebsd || netbsd || openbsd

package queue

import (
	"errors"
	"os"
	"syscall"
)

func moveExclusive(string, string) error { return errors.ErrUnsupported }

const linkTrap = syscall.SYS_LINKAT

func moveAt(uintptr, uintptr, string, string) error { return errors.ErrUnsupported }

func (p *publication) linkAt(base, name string) error {
	return relativeOp(linkTrap, p.src.Fd(), p.dst.Fd(), 0, base, name)
}

func unchangedSource(_, after os.FileInfo) bool { return after.Sys().(*syscall.Stat_t).Nlink == 1 }
