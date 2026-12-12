package queue

import (
	"errors"
	"syscall"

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
