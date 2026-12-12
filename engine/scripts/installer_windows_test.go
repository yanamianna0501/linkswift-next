package scripts

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Test the bundled layout without touching the user's browser registration.
// The registry root in the temporary script is redirected to a fixture tree.
func TestWindowsInstaller(t *testing.T) {
	root := filepath.Join(t.TempDir(), "测试 folder with spaces")
	scripts := filepath.Join(root, "engine", "scripts")
	bin := filepath.Join(root, "engine", "bin")
	for _, dir := range []string{scripts, bin} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string, data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	host := filepath.Join(bin, "linkswift-host.exe")
	write(host, nil)
	write(filepath.Join(root, "install-host.bat"), read("install-host.bat"))
	ps := string(read("install-host.ps1"))
	if strings.Count(ps, `HKCU:\Software\`) != 3 {
		t.Fatal("unexpected registry layout")
	}
	ps = strings.ReplaceAll(ps, `HKCU:\Software\`, `fixture:\`)
	ps = strings.ReplaceAll(ps, `Set-Item -LiteralPath $registryKey -Value $manifestPath`, `if ($env:FAIL_BROWSER -eq $selected) { throw "injected failure" }
        Set-Content -LiteralPath (Join-Path $registryKey "value") -Value $manifestPath`)
	ps = strings.Replace(ps, `$registryRoots = @{`, `[void](New-PSDrive -Name fixture -PSProvider FileSystem -Root $env:LOCALAPPDATA)
$registryRoots = @{`, 1)
	ps = strings.ReplaceAll(ps, `New-Item -Path $registryKey -Force`, `New-Item -ItemType Directory -Path $registryKey -Force`)
	write(filepath.Join(scripts, "install-host.ps1"), []byte(ps))
	const id = "abcdefghijklmnopabcdefghijklmnop"
	for _, fail := range []string{"chromium", "", ""} {
		cmd := exec.Command("cmd.exe", "/d", "/c", "install-host.bat", id)
		cmd.Dir = root
		cmd.Stdin = strings.NewReader("x\r\n")
		cmd.Env = append(cmd.Environ(), "LOCALAPPDATA="+root, "FAIL_BROWSER="+fail)
		data, err := cmd.CombinedOutput()
		if (err != nil) != (fail != "") || !strings.Contains(string(data), "fixture:") ||
			fail != "" && !strings.Contains(string(data), "failed for chromium") {
			t.Fatalf("%s: %s %v", fail, data, err)
		}
		for _, browser := range []string{"chrome", "chromium", "edge"} {
			var manifest struct {
				Path    string
				Origins []string `json:"allowed_origins"`
			}
			data := read(filepath.Join(root, "LinkSwift", "NativeMessagingHosts", browser, "org.linkswift.engine.json"))
			if err := json.Unmarshal(data, &manifest); err != nil || manifest.Path != host || len(manifest.Origins) != 1 || manifest.Origins[0] != "chrome-extension://"+id+"/" {
				t.Fatal(manifest, err)
			}
		}
	}
}
