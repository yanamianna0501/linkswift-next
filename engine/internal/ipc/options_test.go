package ipc

import (
	"fmt"
	"strings"
	"testing"
)

func TestNewCommandsAndDisjointReplies(t *testing.T) {
	const base = `{"v":1,"id":"` + testID + `",`
	const config = `{"maxBytesPerSec":"9223372036854775807","concurrencyPreset":"aggressive","proxyUrl":"socks5://[::1]:1080"}`
	const job = `,"jobId":"` + testJobID + `"`
	const snapshot = `"snapshot":{"jobId":"` + testJobID + `","seq":"1","phase":"completed","mode":"stream","committedBytes":"0","totalBytes":null,"bytesPerSecond":0,"etaSeconds":null,"chunkCounts":{"pending":0,"inFlight":0,"committed":0},"sha256":null,"error":null,"priority":"high","conflictPolicy":"skip","verifiedHash":{"algorithm":"md5","value":"d41d8cd98f00b204e9800998ecf8427e"},"skippedExisting":true}`
	for _, tc := range []struct{ op, params, result string }{
		{"get_info", "", `"info":{"engineVersion":"0.1.2","protocolVersion":1,"platform":"linux","arch":"amd64","capabilities":[],"config":` + config + "}"},
		{"get_config", "", `"config":` + config},
		{"set_config", `,"config":{"proxyUrl":""}`, `"config":` + config},
		{"pause_all", "", `"affected":0`},
		{"clear_history", "", `"cleared":0`},
		{"set_priority", job + `,"priority":"high"`, snapshot},
		{"reveal_in_folder", job, `"revealed":true,"path":"/tmp/a"`},
	} {
		req, err := DecodeRequest([]byte(base + `"op":"` + tc.op + `"` + tc.params + "}"))
		if err != nil {
			t.Fatal(tc.op, err)
		}
		reply, err := DecodeEnvelope([]byte(base + `"ok":true,` + tc.result + "}"))
		if err != nil || !reply.(Reply).ValidFor(req) {
			t.Fatal(tc.op, err)
		}
		for _, v := range []Envelope{req, reply} {
			data, err := EncodeEnvelope(v)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = DecodeEnvelope(data); err != nil {
				t.Fatal(string(data), err)
			}
		}
		if _, err = DecodeEnvelope([]byte(base + `"ok":true,` + tc.result + `,"next":null}`)); err == nil {
			t.Fatal("accepted mixed reply", tc.op)
		}
	}
	for _, bad := range []string{
		`"op":"get_info"` + job, `"op":"reveal_in_folder"` + job + `,"path":"/tmp"`, `"op":"set_priority"` + job + `,"priority":"low"`,
		`"op":"set_config","config":{}`, `"op":"set_config","config":{"proxyUrl":null}`, `"op":"set_config","config":{"maxBytesPerSec":"01"}`,
		`"op":"set_config","config":{"concurrencyPreset":"fast"}`, `"op":"set_config","config":{"proxyUrl":"","ProxyUrl":"system"}`,
		`"ok":true,"config":{"proxyUrl":"system"}`, `"ok":true,"revealed":false,"path":"a"`, `"ok":true,"affected":-1`,
		`"ok":true,"affected":1,"cleared":1`, `"ok":true,"cleared":9007199254740992`, `"ok":true,"info":{"engineVersion":"v","protocolVersion":1,"platform":"a","arch":"b","capabilities":[null],"config":` + config + "}",
		`"ok":true,` + strings.Replace(snapshot, `"high"`, `""`, 1), `"ok":true,` + strings.Replace(snapshot, `"skippedExisting":true`, `"skippedExisting":null`, 1),
	} {
		if _, err := DecodeEnvelope([]byte(base + bad + "}")); err == nil {
			t.Error("accepted", bad)
		}
	}
	n := int64(0)
	if _, err := EncodeEnvelope(Reply{V: 1, ID: testID, OK: true, Affected: &n, Cleared: &n}); err == nil {
		t.Fatal("mixed typed reply")
	}
}

func TestSourceOptionsAndProxyValidation(t *testing.T) {
	for _, v := range []string{"", "system", "http://a", "HTTPS://host:44/path", "socks5://[::1]:1080"} {
		if !ValidProxyURL(v) {
			t.Error(v)
		}
	}
	for _, v := range []string{"http://a:0", "socks5://user@host", "https://a:65536", "socks5://", "file://test", "http://a/%no", "http://a/\u00a0", "http://a/" + strings.Repeat("a", 504)} {
		if ValidProxyURL(v) {
			t.Error(v)
		}
	}
	sha := strings.Repeat("0", 64)
	payload := fmt.Sprintf(`{"v":1,"id":"%s","op":"submit","spec":{"jobId":"%s","provider":"mockdrive","fileId":"","fileName":"a","expectedBytes":null,"expectedSha256":"%s","priority":"normal","conflictPolicy":"overwrite","expectedHash":{"algorithm":"sha256","value":"%s"}},"source":{"url":"https://p","headers":[],"cookies":[],"mirrors":["http://a","https://b"]}}`, testID, testJobID, sha, sha)
	if _, err := DecodeRequest([]byte(payload)); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{sha, strings.Repeat("1", 64)}, {`"algorithm":"sha256"`, `"algorithm":"md5"`}, {`"algorithm"`, `"extra":1,"algorithm"`},
		{"overwrite", "invalid"}, {"normal", ""}, {`"http://a"`, `"https://b"`}, {"http://a", "ftp://a"},
		{`["http://a","https://b"]`, "null"}, {`"http://a"`, `"http://1","http://2","http://3","http://4","http://5","http://6","http://7","http://8"`},
	} {
		if _, err := DecodeRequest([]byte(strings.Replace(payload, pair[0], pair[1], 1))); err == nil {
			t.Error("accepted", pair)
		}
	}
}
