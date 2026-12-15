#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [--browser all|ego|chrome|chromium|edge|brave | --user-data-dir <directory>] <extension-id>\n' "${0##*/}"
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
  all|ego|chrome|chromium|edge|brave) ;;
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
    edge_dir="$support_dir/Microsoft Edge/NativeMessagingHosts"
    brave_dir="$support_dir/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    ;;
  Linux)
    config_dir=${CHROME_CONFIG_HOME:-${XDG_CONFIG_HOME:-"$HOME/.config"}}
    ego_dir=
    chrome_dir="$config_dir/google-chrome/NativeMessagingHosts"
    chromium_dir="$config_dir/chromium/NativeMessagingHosts"
    edge_dir="$config_dir/microsoft-edge/NativeMessagingHosts"
    brave_dir="$config_dir/BraveSoftware/Brave-Browser/NativeMessagingHosts"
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

merge_origins() {
  if ! command -v node >/dev/null; then
    printf 'Node.js is required to preserve allowed_origins. Leaving %s unchanged.\n' "$1" >&2
    return 1
  fi
  node --input-type=module - "$1" "$extension_id" <<'NODE'
import { readFileSync } from 'node:fs';
const [file, id] = process.argv.slice(2);
try {
  const { allowed_origins: existing } = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(existing) || !existing.every(origin =>
    typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}\/$/.test(origin))) {
    throw new Error('Invalid allowed_origins');
  }
  console.log(JSON.stringify([...new Set([...existing, `chrome-extension://${id}/`])]));
} catch (error) {
  console.error(`Cannot preserve allowed_origins in ${file}: ${error.message}. Manifest unchanged.`);
  process.exitCode = 1;
}
NODE
}

write_manifest() {
  local destination=$1
  local manifest="$destination/org.linkswift.engine.json"
  local origins="[\"chrome-extension://$extension_id/\"]"
  if [[ "${2:-}" == merge && -e "$manifest" ]]; then
    origins=$(merge_origins "$manifest")
  fi
  mkdir -p -- "$destination"
  temporary=$(mktemp "$destination/.org.linkswift.engine.XXXXXX")
  cat > "$temporary" <<EOF
{
  "name": "org.linkswift.engine",
  "description": "LinkSwift download engine",
  "path": $(json_string "$installed_binary"),
  "type": "stdio",
  "allowed_origins": $origins
}
EOF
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
  # ego lite also reads Chrome's registration. Keep each browser's existing grants separate.
  write_manifest "$ego_dir" merge
  write_manifest "$chrome_dir" merge
elif [[ "$browser" == all || "$browser" == chrome ]]; then
  write_manifest "$chrome_dir"
fi
if [[ "$browser" == all || "$browser" == chromium ]]; then
  write_manifest "$chromium_dir"
fi
if [[ "$browser" == all || "$browser" == edge ]]; then
  write_manifest "$edge_dir" merge
fi
if [[ "$browser" == all || "$browser" == brave ]]; then
  write_manifest "$brave_dir" merge
fi
if [[ "$browser" == ego || ( "$browser" == all && -n "$ego_dir" ) ]]; then
  # The classroom manifest pins its ID with a public key. Live unpacked IDs depend on the path.
  profile=live
  if [[ "$extension_id" == lakgfcambkjdcmijdbbphbnjicfcgpfo ]]; then profile=classroom; fi
  extension_dir="${engine_dir%/*}/packages/extension/dist-$profile"
  if [[ "$profile" == live && -f "${engine_dir%/*}/extension/manifest.json" ]]; then
    extension_dir="${engine_dir%/*}/extension"
  fi
  printf '\nego lite: open chrome://extensions, enable Developer mode, then click Load unpacked and select:\n%s\n' \
    "$extension_dir"
fi
