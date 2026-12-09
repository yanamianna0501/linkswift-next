package ipc

import (
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var sourceURLPattern = regexp.MustCompile(`^[hH][tT][tT][pP][sS]?://[^/?#@\\\x00-\x20\x7f]+(?:[/?#][^\\\x00-\x20\x7f]*)?$`)

func validSourceURL(raw string) bool {
	if !sourceURLPattern.MatchString(raw) {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil {
		return false
	}
	if port := parsed.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return false
		}
	}
	if strings.HasPrefix(parsed.Host, "[") {
		address, err := netip.ParseAddr(parsed.Hostname())
		return err == nil && address.Is6() && address.Zone() == ""
	}
	return !strings.ContainsAny(parsed.Hostname(), ":[]<>^|")
}
