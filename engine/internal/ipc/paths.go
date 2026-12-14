package ipc

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	windowsAbsolute = regexp.MustCompile(`^(?:[A-Za-z]:[/\\]|(?://|\\\\)[^/\\?:]+[/\\][^/\\?:]+(?:[/\\]|$))`)
	reservedDevice  = regexp.MustCompile(`(?i)^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$`)
)

// ValidSaveDir checks the portable wire syntax. Filesystem callers also
// check that the path is absolute on the host and resolves to a directory.
func ValidSaveDir(path string) bool {
	if path == "" || !utf8.ValidString(path) || utf8.RuneCountInString(path) > 4096 || strings.ContainsAny(path, "\r\n\x00") {
		return false
	}
	posix := path[0] == '/' && (len(path) == 1 || !strings.ContainsRune(`/\`, rune(path[1])))
	if !posix && !windowsAbsolute.MatchString(path) {
		return false
	}
	for part := range strings.SplitSeq(strings.ReplaceAll(path, `\`, "/"), "/") {
		if !posix {
			part = strings.TrimRight(part, " ")
		}
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

const PartsDirectory = ".linkswift-parts"

func ValidRelativePath(path string) bool {
	first := true
	for part := range strings.SplitSeq(strings.ReplaceAll(path, `\`, "/"), "/") {
		if !ValidBasename(part) || first && strings.EqualFold(part, PartsDirectory) {
			return false
		}
		first = false
	}
	return true
}

// ValidBasename identifies a portable single path component for a download destination.
// Protocol v1 carries any fileName string, so the engine calls this before using the name.
func ValidBasename(name string) bool {
	return len(name) <= 255 && validComponent(name)
}

func validComponent(name string) bool {
	if name == "" || !utf8.ValidString(name) || strings.ContainsAny(name, `/\<>:"|?*`) ||
		strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") ||
		strings.ContainsFunc(name, unicode.IsControl) {
		return false
	}
	stem, _, _ := strings.Cut(name, ".")
	return !reservedDevice.MatchString(strings.TrimRight(stem, " "))
}
