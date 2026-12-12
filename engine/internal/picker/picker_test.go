package picker

import (
	"context"
	"strings"
	"testing"
)

type picked string

func (p picked) Pick(context.Context, string, string) (string, error) { return string(p), nil }

func TestSelectChecksBeforeCleaning(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"relative", root + "/../other", root + "/./here", root + "/\n", root + "/\r", root + "/\x00", root + strings.Repeat("猫", 4096)} {
		if path, err := Select(t.Context(), picked(dir), "", ""); err == nil || path != "" {
			t.Errorf("accepted %q", dir)
		}
	}
}
