#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [--browser all|ego|chrome|chromium | --user-data-dir <directory>] <extension-id>\n' "${0##*/}"
}

browser=
user_data_dir=
extension_id=
while (($#)); do
  case "$1" in
    --browser)
      if (($# < 2)) || [[ -z "$2" ]]; then usage >&2; exit 2; fi
      browser=$2
      shift 2
      ;;
    --user-data-dir)
      if (($# < 2)) || [[ -z "$2" || "$2" == -* ]]; then usage >&2; exit 2; fi
      user_data_dir=$2
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    -*)
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "$extension_id" ]]; then usage >&2; exit 2; fi
      extension_id=$1
      shift
      ;;
  esac
done

if [[ -n "$browser" && -n "$user_data_dir" ]]; then usage >&2; exit 2; fi
browser=${browser:-all}
case "$browser" in
  all|ego|chrome|chromium) ;;
  *) usage >&2; exit 2 ;;
esac
if [[ ! "$extension_id" =~ ^[a-p]{32}$ ]]; then
  printf 'Extension ID must contain exactly 32 lowercase letters from a through p.\n' >&2
  exit 2
fi

engine_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
binary="$engine_dir/bin/linkswift-host"
if [[ ! -f "$binary" || ! -x "$binary" ]]; then
  printf 'Build the native host with npm run build:engine. Expected executable at %s\n' "$binary" >&2
  exit 1
fi

temporary=
trap 'if [[ -n "$temporary" ]]; then rm -f -- "$temporary"; fi' EXIT
installed_binary="$binary"

case "$(uname -s)" in
  Darwin)
    support_dir="$HOME/Library/Application Support"
    bin_dir="$support_dir/LinkSwift/bin"
    installed_binary="$bin_dir/linkswift-host"
    mkdir -p -- "$bin_dir"
    temporary=$(mktemp "$bin_dir/.linkswift-host.XXXXXX")
    cp -- "$binary" "$temporary"
    chmod 0755 "$temporary"
    xattr -d com.apple.quarantine "$temporary" 2>/dev/null || true
    mv -f -- "$temporary" "$installed_binary"
    temporary=
    ego_dir="$support_dir/Citro Labs/ego lite/NativeMessagingHosts"
    chrome_dir="$support_dir/Google/Chrome/NativeMessagingHosts"
    chromium_dir="$support_dir/Chromium/NativeMessagingHosts"
    ;;
  Linux)
    config_dir=${CHROME_CONFIG_HOME:-${XDG_CONFIG_HOME:-"$HOME/.config"}}
    ego_dir=
    chrome_dir="$config_dir/google-chrome/NativeMessagingHosts"
    chromium_dir="$config_dir/chromium/NativeMessagingHosts"
    ;;
  *)
    printf 'This installer supports macOS and Linux. Use install-host.ps1 on Windows.\n' >&2
    exit 1
    ;;
esac

json_string() {
  local value=$1 character replacement code
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  for ((code = 1; code < 32; code++)); do
    printf -v character '%03o' "$code"
    printf -v character '%b' "\\$character"
    printf -v replacement '\\u%04x' "$code"
    value=${value//"$character"/"$replacement"}
  done
  printf '"%s"' "$value"
}

write_manifest() {
  local destination=$1
  mkdir -p -- "$destination"
  temporary=$(mktemp "$destination/.org.linkswift.engine.XXXXXX")
  cat > "$temporary" <<EOF
{
  "name": "org.linkswift.engine",
  "description": "LinkSwift download engine",
  "path": $(json_string "$installed_binary"),
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$extension_id/"]
}
EOF
  local manifest="$destination/org.linkswift.engine.json"
  mv -f -- "$temporary" "$manifest"
  temporary=
  printf '%s\n' "$manifest"
}

if [[ -n "$user_data_dir" ]]; then
  mkdir -p -- "$user_data_dir"
  user_data_dir=$(cd -- "$user_data_dir" && pwd -P)
  write_manifest "$user_data_dir/NativeMessagingHosts"
  exit 0
fi

if [[ "$browser" == ego || ( "$browser" == all && -n "$ego_dir" ) ]]; then
  if [[ -z "$ego_dir" ]]; then
    printf 'The ego lite host location is available on macOS.\n' >&2
    exit 1
  fi
  write_manifest "$ego_dir"
fi
if [[ "$browser" == all || "$browser" == chrome || ( "$browser" == ego && -n "$ego_dir" ) ]]; then
  write_manifest "$chrome_dir"
fi
if [[ "$browser" == all || "$browser" == chromium ]]; then
  write_manifest "$chromium_dir"
fi
if [[ "$browser" == ego || ( "$browser" == all && -n "$ego_dir" ) ]]; then
  printf '\nego lite: open chrome://extensions, enable Developer mode, then click Load unpacked and select:\n%s\n' \
    "${engine_dir%/*}/packages/extension/dist-classroom"
fi
