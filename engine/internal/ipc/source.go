package ipc

import (
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var sourceURLPattern = regexp.MustCompile(`^[hH][tT][tT][pP][sS]?://(?:[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.?|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?(?:[/?#][^\\\x00-\x20\x7f]*)?$`)

func validSourceURL(raw string) bool {
	if !utf8.ValidString(raw) || !sourceURLPattern.MatchString(raw) {
		return false
	}
	// net/url leaves RawQuery uninterpreted, including invalid percent escapes.
	if _, err := url.PathUnescape(raw); err != nil {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil {
		return false
	}
	if port := parsed.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return false
		}
	}
	if strings.HasPrefix(parsed.Host, "[") {
		address, err := netip.ParseAddr(parsed.Hostname())
		return err == nil && address.Is6() && address.Zone() == ""
	}
	host := parsed.Hostname()
	return !strings.ContainsAny(host, ":[]<>^|%") && validNumericHost(host)
}

// WHATWG treats a hostname ending in a number as IPv4, including abbreviated,
// octal and hexadecimal forms. net/url alone accepts out-of-range components.
func validNumericHost(host string) bool {
	parts := strings.Split(strings.TrimSuffix(host, "."), ".")
	last := parts[len(parts)-1]
	if last == "" {
		return true
	}
	if strings.Trim(last, "0123456789") != "" &&
		(!strings.HasPrefix(strings.ToLower(last), "0x") || strings.Trim(last[2:], "0123456789abcdefABCDEF") != "") {
		return true
	}
	if len(parts) > 4 {
		return false
	}
	for i, part := range parts {
		base := 10
		if len(part) > 1 && part[0] == '0' {
			if part[1] == 'x' || part[1] == 'X' {
				base, part = 16, part[2:]
				if part == "" {
					part = "0"
				}
			} else {
				base = 8
			}
		}
		bits := 8
		if i == len(parts)-1 {
			bits = 32 - 8*i
		}
		if _, err := strconv.ParseUint(part, base, bits); err != nil {
			return false
		}
	}
	return true
}
