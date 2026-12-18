//go:build integration

package integration

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestDebugMockDriveRequiresLoopbackGrant(t *testing.T) {
	d := startDrive(t, 0)
	f := d.fixture(t, "tiny")
	const origin = "chrome-extension://lakgfcambkjdcmijdbbphbnjicfcgpfo"
	for _, grant := range []bool{false, true} {
		t.Run(fmt.Sprintf("grant=%t", grant), func(t *testing.T) {
			dir := t.TempDir()
			args := []string{"--debug-http", "127.0.0.1:0", "--debug-origin", origin, "--state-dir", t.TempDir(), "--download-dir", dir}
			if grant {
				args = append(args, "--allow-loopback")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, hostBinary, args...)
			stderr, err := cmd.StderrPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { cancel(); _ = cmd.Wait() }()
			line, err := bufio.NewReader(stderr).ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			addr, token, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(line), "linkswift: debug http="), " token=")
			if !ok || !strings.HasPrefix(addr, "127.0.0.1:") {
				t.Fatal("missing debug listener")
			}
			rpc := func(op string, data map[string]any) envelope {
				t.Helper()
				id := uuid()
				data["v"], data["op"], data["id"] = 1, op, id
				b, err := json.Marshal(data)
				if err != nil {
					t.Fatal(err)
				}
				req, err := http.NewRequestWithContext(ctx, "POST", "http://"+addr+"/v1/rpc", bytes.NewReader(b))
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Origin", origin)
				req.Header.Set("Authorization", "Bearer "+token)
				res, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				var reply envelope
				if err := json.NewDecoder(res.Body).Decode(&reply); err != nil || reply.ID != id {
					t.Fatal(res.Status, err)
				}
				return reply
			}
			job := uuid()
			reply := rpc("submit", map[string]any{
				"spec":   map[string]any{"jobId": job, "provider": "mockdrive", "fileId": f.ID, "fileName": f.Name, "expectedBytes": f.Size, "expectedSha256": f.SHA256},
				"source": at(d.url(f.ID, "range")),
			})
			if !grant {
				if reply.OK || reply.Error != "DENIED" {
					t.Fatal(reply)
				}
				return
			}
			for reply.OK && reply.Snapshot.Phase != "completed" && reply.Snapshot.Error == "" {
				time.Sleep(20 * time.Millisecond)
				reply = rpc("get", map[string]any{"jobId": job})
			}
			assertPublished(t, dir, f, reply.Snapshot)
		})
	}
}
