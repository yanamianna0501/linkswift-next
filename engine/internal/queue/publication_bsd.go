//go:build dragonfly || freebsd || netbsd || openbsd

package queue

import "errors"

func moveExclusive(string, string) error { return errors.ErrUnsupported }
