package picker

import (
	"context"
	"fmt"
	"os/exec"
)

// Use the Standard Additions "choose folder" event codes so the script
// compiles even when osascript cannot load the scripting dictionary.
const chooseFolder = `on run argv
	set dialogTitle to item 1 of argv
	set initialDir to item 2 of argv
	try
		if initialDir is "" then
			set pickedFolder to «event sysostfl» given «class prmp»:dialogTitle
		else
			set initialFolder to (POSIX file initialDir) as alias
			set pickedFolder to «event sysostfl» given «class prmp»:dialogTitle, «class dflc»:initialFolder
		end if
		return POSIX path of pickedFolder
	on error number -128
		return ""
	end try
end run`

func (s System) Pick(ctx context.Context, initialDir, title string) (string, error) {
	if title == "" {
		title = "Choose a download folder"
	}
	output, err := s.output(exec.CommandContext(ctx, "/usr/bin/osascript", "-e", chooseFolder, "--", title, initialDir))
	if err != nil {
		return "", fmt.Errorf("macOS folder dialog failed: %w", err)
	}
	return outputPath(output), nil
}
