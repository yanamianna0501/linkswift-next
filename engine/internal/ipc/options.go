package ipc

import (
	"bytes"
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf8"
)

type HashAlgorithm string
type ExpectedHash struct {
	Algorithm HashAlgorithm `json:"algorithm"`
	Value     string        `json:"value"`
}

type ConflictPolicy string
type JobPriority string
type ConcurrencyPreset string

const (
	Rename       ConflictPolicy    = "rename"
	Skip         ConflictPolicy    = "skip"
	Overwrite    ConflictPolicy    = "overwrite"
	Normal       JobPriority       = "normal"
	High         JobPriority       = "high"
	Conservative ConcurrencyPreset = "conservative"
	Balanced     ConcurrencyPreset = "balanced"
	Aggressive   ConcurrencyPreset = "aggressive"
)

func (p JobPriority) Valid() bool       { return p == Normal || p == High }
func (c ConcurrencyPreset) Valid() bool { return c == Conservative || c == Balanced || c == Aggressive }

func (h ExpectedHash) Valid() bool {
	size := map[HashAlgorithm]int{"sha256": 64, "md5": 32, "sha1": 40}[h.Algorithm]
	if size == 0 || len(h.Value) != size || strings.ToLower(h.Value) != h.Value {
		return false
	}
	_, err := hex.DecodeString(h.Value)
	return err == nil
}

func validOptions(p JobPriority, c ConflictPolicy, h *ExpectedHash) bool {
	return (p == "" || p.Valid()) && (c == "" || c == Rename || c == Skip || c == Overwrite) && (h == nil || h.Valid())
}

func (s Spec) ValidOptions() bool {
	return validOptions(s.Priority, s.ConflictPolicy, s.ExpectedHash) &&
		(s.ExpectedHash == nil || s.ExpectedHash.Algorithm != "sha256" || s.ExpectedSHA256 == nil || s.ExpectedHash.Value == *s.ExpectedSHA256)
}

func (f *wireObject) options(p *JobPriority, c *ConflictPolicy) {
	if f.has("priority") {
		f.read("priority", p)
		if *p == "" {
			f.err = ErrInvalidEnvelope
		}
	}
	if f.has("conflictPolicy") {
		f.read("conflictPolicy", c)
		if *c == "" {
			f.err = ErrInvalidEnvelope
		}
	}
}

func (f *wireObject) hash(name string) *ExpectedHash {
	if !f.has(name) {
		return nil
	}
	raw := f.take(name)
	if bytes.Equal(raw, []byte("null")) {
		return nil
	}
	fields := readFields(raw)
	var h ExpectedHash
	fields.read("algorithm", &h.Algorithm)
	fields.read("value", &h.Value)
	if fields.finish() != nil {
		f.err = ErrInvalidEnvelope
	}
	return &h
}

func ValidMirrors(urls []string) bool {
	if len(urls) > 8 {
		return false
	}
	seen := map[string]bool{}
	for _, u := range urls {
		if seen[u] || !validSourceURL(u) {
			return false
		}
		seen[u] = true
	}
	return true
}

func needsJobID(op string) bool {
	switch op {
	case "submit", "pick_directory", "get_info", "get_config", "set_config", "pause_all", "clear_history":
		return false
	}
	return true
}

type EngineConfig struct {
	MaxBytesPerSec    UInt              `json:"maxBytesPerSec"`
	ConcurrencyPreset ConcurrencyPreset `json:"concurrencyPreset"`
	ProxyURL          string            `json:"proxyUrl"`
}

type EngineConfigPatch struct {
	MaxBytesPerSec    *UInt              `json:"maxBytesPerSec,omitempty"`
	ConcurrencyPreset *ConcurrencyPreset `json:"concurrencyPreset,omitempty"`
	ProxyURL          *string            `json:"proxyUrl,omitempty"`
}

type EngineInfo struct {
	EngineVersion   string       `json:"engineVersion"`
	ProtocolVersion int          `json:"protocolVersion"`
	Platform        string       `json:"platform"`
	Arch            string       `json:"arch"`
	Capabilities    []string     `json:"capabilities"`
	Config          EngineConfig `json:"config"`
}

func (i EngineInfo) valid() bool {
	for _, s := range i.Capabilities {
		if !utf8.ValidString(s) {
			return false
		}
	}
	return i.ProtocolVersion == Version && utf8.ValidString(i.EngineVersion) && utf8.ValidString(i.Platform) && utf8.ValidString(i.Arch) && i.Capabilities != nil && i.Config.Valid()
}

func ValidProxyURL(u string) bool {
	if u == "" || u == "system" {
		return true
	}
	if utf8.RuneCountInString(u) > 512 || strings.ContainsFunc(u, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\ufeff' }) {
		return false
	}
	if len(u) >= 7 && strings.EqualFold(u[:7], "socks5:") {
		u = "http:" + u[7:]
	}
	return validSourceURL(u)
}

func (c EngineConfig) Valid() bool {
	return c.MaxBytesPerSec >= 0 && c.ConcurrencyPreset.Valid() && ValidProxyURL(c.ProxyURL)
}

func (p EngineConfigPatch) Valid() bool {
	return p != (EngineConfigPatch{}) && (p.MaxBytesPerSec == nil || *p.MaxBytesPerSec >= 0) &&
		(p.ConcurrencyPreset == nil || p.ConcurrencyPreset.Valid()) && (p.ProxyURL == nil || ValidProxyURL(*p.ProxyURL))
}

func (p EngineConfigPatch) Apply(c EngineConfig) EngineConfig {
	if p.MaxBytesPerSec != nil {
		c.MaxBytesPerSec = *p.MaxBytesPerSec
	}
	if p.ConcurrencyPreset != nil {
		c.ConcurrencyPreset = *p.ConcurrencyPreset
	}
	if p.ProxyURL != nil {
		c.ProxyURL = *p.ProxyURL
	}
	return c
}

func decodePatch(f *wireObject) (EngineConfigPatch, error) {
	var p EngineConfigPatch
	if f.has("maxBytesPerSec") {
		f.read("maxBytesPerSec", &p.MaxBytesPerSec)
	}
	if f.has("concurrencyPreset") {
		f.read("concurrencyPreset", &p.ConcurrencyPreset)
	}
	if f.has("proxyUrl") {
		f.read("proxyUrl", &p.ProxyURL)
	}
	if !p.Valid() {
		return p, ErrInvalidEnvelope
	}
	return p, f.finish()
}

func DecodeConfig(raw []byte) (EngineConfig, error) {
	p, err := decodePatch(readObject(raw))
	if err != nil || p.MaxBytesPerSec == nil || p.ConcurrencyPreset == nil || p.ProxyURL == nil {
		return EngineConfig{}, ErrInvalidEnvelope
	}
	return p.Apply(EngineConfig{}), nil
}
