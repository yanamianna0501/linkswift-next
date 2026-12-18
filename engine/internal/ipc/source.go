package ipc

import (
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const dnsName = `[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.?`

var dnsNamePattern = regexp.MustCompile(`^` + dnsName + `$`)
var sourceURLPattern = regexp.MustCompile(`^[hH][tT][tT][pP][sS]?://(?:` + dnsName + `|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?(?:[/?#][^\\\x00-\x20\x7f]*)?$`)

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
	return validNumericHost(parsed.Hostname())
}

// ValidDNSHost applies the same ASCII authority rules to redirect hosts.
// Internationalized names must already be in IDNA A-label form.
func ValidDNSHost(host string) bool {
	return dnsNamePattern.MatchString(host) && validNumericHost(host)
}

// WHATWG parses a numeric final label as IPv4. Only accept the exact
// dotted-decimal spelling, before any browser URL normalization.
func validNumericHost(host string) bool {
	name := strings.TrimSuffix(host, ".")
	last := name[strings.LastIndexByte(name, '.')+1:]
	if strings.Trim(last, "0123456789") != "" &&
		(!strings.HasPrefix(strings.ToLower(last), "0x") || strings.Trim(last[2:], "0123456789abcdefABCDEF") != "") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Is4()
}
