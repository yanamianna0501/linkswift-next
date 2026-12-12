package picker

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"
)

const chooseFolder = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
try {
    $dialog.Description = $env:LINKSWIFT_PICKER_TITLE
    if ($env:LINKSWIFT_PICKER_DIR) { $dialog.SelectedPath = $env:LINKSWIFT_PICKER_DIR }
    $result = $dialog.ShowDialog()
    if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::WriteLine($dialog.SelectedPath)
    } elseif ($result -ne [System.Windows.Forms.DialogResult]::Cancel) {
        throw 'Unexpected folder dialog result'
    }
} finally {
    $dialog.Dispose()
}
`

func (s System) Pick(ctx context.Context, initialDir, title string) (string, error) {
	if title == "" {
		title = "Choose a download folder"
	}
	command := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", chooseFolder)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	command.Env = append(command.Environ(), "LINKSWIFT_PICKER_TITLE="+title, "LINKSWIFT_PICKER_DIR="+initialDir)
	output, err := s.output(command)
	if err != nil {
		return "", fmt.Errorf("Windows folder dialog failed: %w", err)
	}
	return outputPath(output), nil
}
