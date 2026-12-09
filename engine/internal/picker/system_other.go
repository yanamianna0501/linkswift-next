//go:build !darwin && !windows && !linux

package picker

import (
	"context"
	"errors"
)

func (System) Pick(context.Context, string, string) (string, error) {
	return "", errors.New("folder selection is unavailable on this platform")
}
