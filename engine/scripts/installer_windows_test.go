package scripts

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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
	// Exercise real registry value types and deletion under a unique disposable HKCU key.
	fixture := `Software\LinkSwift-Test-` + rand.Text()
	const injection = "$key.Flush()"
	if strings.Count(ps, `'Software\`) != 3 || strings.Count(ps, injection) != 1 {
		t.Fatal("unexpected registry layout")
	}
	ps = strings.ReplaceAll(ps, `'Software\`, "'"+fixture+`\`)
	ps = strings.Replace(ps, injection, injection+`
            if ($env:FAIL_BROWSER -eq $selected) { throw 'injected after registration' }`, 1)
	write(filepath.Join(scripts, "install-host.ps1"), []byte(ps))
	t.Cleanup(func() {
		if out, err := exec.Command("reg.exe", "delete", `HKCU\`+fixture, "/f").CombinedOutput(); err != nil {
			t.Errorf("removing fixture: %s %v", out, err)
		}
	})
	const id = "abcdefghijklmnopabcdefghijklmnop"
	const second = "pppppppppppppppppppppppppppppppp"
	run := func(fail, inject string, args ...string) {
		t.Helper()
		cmd := exec.Command("cmd.exe", append([]string{"/d", "/c", "install-host.bat"}, args...)...)
		cmd.Dir = root
		cmd.Stdin = strings.NewReader("x\r\n")
		cmd.Env = append(cmd.Environ(), "LOCALAPPDATA="+root, "FAIL_BROWSER="+inject)
		data, err := cmd.CombinedOutput()
		if (err != nil) != (fail != "") || !strings.Contains(string(data), fail) {
			t.Fatalf("%v: %s %v", args, data, err)
		}
	}
	path := func(browser string) string {
		return filepath.Join(root, "LinkSwift", "NativeMessagingHosts", browser, "org.linkswift.engine.json")
	}
	check := func(browser string, ids ...string) {
		t.Helper()
		var manifest struct {
			Path    string
			Origins []string `json:"allowed_origins"`
		}
		if err := json.Unmarshal(read(path(browser)), &manifest); err != nil {
			t.Fatal(err)
		}
		var want []string
		for _, origin := range ids {
			want = append(want, "chrome-extension://"+origin+"/")
		}
		if manifest.Path != host || !slices.Equal(manifest.Origins, want) {
			t.Fatalf("%s: %+v, want %v", browser, manifest, want)
		}
		if files, err := os.ReadDir(filepath.Dir(path(browser))); err != nil || len(files) != 1 {
			t.Fatalf("leftover files: %v %v", files, err)
		}
	}

	key := `HKCU\` + fixture + `\Chromium\NativeMessagingHosts\org.linkswift.engine`
	run("injected after registration", "chromium", id)
	check("chrome", id)
	check("edge", id)
	if _, err := os.Stat(path("chromium")); !os.IsNotExist(err) {
		t.Fatalf("unexpected manifest after failed first registration: %v", err)
	}
	if exec.Command("reg.exe", "query", key).Run() == nil {
		t.Fatal("new registry key survived rollback")
	}

	run("", "", id, "-Browser", "chromium")
	for range 2 {
		run("", "", second, "-Browsers", "chrome,edge")
	}
	check("chromium", id)
	check("chrome", id, second)
	check("edge", id, second)

	// A failed update must restore both the exact bytes and the old default value.
	old := read(path("chromium"))
	if out, err := exec.Command("reg.exe", "add", key, "/ve", "/t", "REG_EXPAND_SZ", "/d", `%TEMP%\old.json`, "/f").CombinedOutput(); err != nil {
		t.Fatalf("seed value: %s %v", out, err)
	}
	checkBackup := func() {
		t.Helper()
		out, err := exec.Command("reg.exe", "query", key, "/ve").CombinedOutput()
		if err != nil || !bytes.Contains(out, []byte("REG_EXPAND_SZ")) || !bytes.Contains(out, []byte(`%TEMP%\old.json`)) {
			t.Fatalf("lost default value: %s %v", out, err)
		}
	}
	run("injected after registration", "chromium", second, "-Browsers", "chromium")
	checkBackup()
	check("chromium", id)
	if !bytes.Equal(read(path("chromium")), old) {
		t.Fatal("original manifest changed")
	}

	bad := bytes.ReplaceAll(old, []byte("chrome-extension://"+id+"/"), []byte("*"))
	write(path("chromium"), bad)
	run("invalid extension origin", "", second, "-Browsers", "chromium")
	checkBackup()
	if !bytes.Equal(read(path("chromium")), bad) {
		t.Fatal("invalid manifest was overwritten without consent")
	}
	run("", "", second, "-Browsers", "chrome,chromium", "-ReplaceOrigins")
	check("chrome", second)
	check("chromium", second)
	check("edge", id, second)
}
