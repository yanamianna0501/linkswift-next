#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [--replace] [--browser all|ego|chrome|chromium|edge|brave | --user-data-dir <directory>] [extension-id]\n' "${0##*/}"
}

replace=false
browser=
user_data_dir=
extension_id=
explicit_id=false
while (($#)); do
  case "$1" in
    --replace)
      replace=true
      shift
      ;;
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
      if $explicit_id; then usage >&2; exit 2; fi
      explicit_id=true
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
engine_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
binary="$engine_dir/bin/linkswift-host"
if [[ ! -f "$binary" || ! -x "$binary" ]]; then
  printf 'Build the native host with npm run build:engine. Expected executable at %s\n' "$binary" >&2
  exit 1
fi

temporary=
trap 'if [[ -n "$temporary" ]]; then rm -f -- "$temporary"; fi' EXIT
installed_binary="$binary"

platform=$(uname -s)
case "$platform" in
  Darwin)
    support_dir="$HOME/Library/Application Support"
    bin_dir="$support_dir/LinkSwift/bin"
    installed_binary="$bin_dir/linkswift-host"
    ego_dir="$support_dir/Citro Labs/ego lite/NativeMessagingHosts"
    chrome_dir="$support_dir/Google/Chrome/NativeMessagingHosts"
    chromium_dir="$support_dir/Chromium/NativeMessagingHosts"
    edge_dir="$support_dir/Microsoft Edge/NativeMessagingHosts"
    brave_dir="$support_dir/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    ;;
  Linux)
    config_dir=${CHROME_CONFIG_HOME:-${XDG_CONFIG_HOME:-"$HOME/.config"}}
    ego_dir=
    if [[ "$browser" == ego || -d "$config_dir/Citro Labs/ego lite" ]]; then
      ego_dir="$config_dir/Citro Labs/ego lite/NativeMessagingHosts"
    fi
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

find_extension_ids() {
  local root file extension="${engine_dir%/*}/extension"
  local files=()
  for root in "$@"; do
    for file in "$root"/*/{Preferences,Secure\ Preferences}; do
      if [[ -f "$file" && -r "$file" ]]; then files+=("$file"); fi
    done
  done
  ((${#files[@]})) || return 0
  # jq ships with recent macOS. Linux desktops often have Python instead.
  if command -v jq >/dev/null; then
    for file in "${files[@]}"; do
      jq -sr --arg dir "$extension" --arg profile "${file%/*}" '
        select(length == 1) | .[0].extensions.settings | objects | to_entries[] |
        select(.key | test("^[a-p]{32}\\z")) | select(.value | type == "object") |
        select(.value.location == null or .value.location == 4 or .value.location == 8) |
        select(((.value.path? // "") | tostring | rtrimstr("/")) == $dir or
               ((.value.manifest.name? // .value.name // "") | strings | ascii_downcase |
                 . == "linkswift" or . == "linkswift next")) |
        [.key, ($profile | split("/") | .[-2:] | join("/") | gsub("[[:cntrl:]]"; "?"))] |
        @tsv' < "$file" 2>/dev/null || continue
    done
  elif command -v python3 >/dev/null; then
    python3 -I - "$extension" "${files[@]}" <<'PY'
import json, os, re, sys

for file in sys.argv[2:]:
    try:
        with open(file, encoding='utf-8') as stream:
            entries = json.load(stream)['extensions']['settings']
        for key, entry in entries.items():
            if not re.fullmatch('[a-p]{32}', key) or not isinstance(entry, dict):
                continue
            if entry.get('location') not in (None, 4, 8):
                continue
            path = entry.get('path')
            manifest = entry.get('manifest')
            name = manifest.get('name', entry.get('name')) if isinstance(manifest, dict) else entry.get('name')
            if (isinstance(path, str) and os.path.normpath(path) == sys.argv[1]) or \
                    str(name).lower() in ('linkswift', 'linkswift next'):
                profile = '/'.join(file.split('/')[-3:-1])
                print(key, re.sub(r'[\x00-\x1f\x7f]', '?', profile), sep='\t')
    except (OSError, ValueError, KeyError, AttributeError, TypeError, RecursionError):
        continue
PY
  else
    printf 'Automatic detection requires jq or Python 3.\n' >&2
  fi
}

if ! $explicit_id; then
  if [[ -n "$user_data_dir" ]]; then
    roots=("$user_data_dir")
  else
    roots=()
    for target in chrome chromium edge brave ego; do
      if [[ "$browser" != all && "$browser" != "$target" ]]; then continue; fi
      variable="${target}_dir"
      directory="${!variable}"
      if [[ -n "$directory" ]]; then roots+=("${directory%/*}"); fi
    done
  fi
  ids=()
  profiles=()
  while IFS=$'\t' read -r id profile; do
    if [[ "$id" =~ ^[a-p]{32}$ ]]; then
      ids+=("$id")
      profiles+=("$profile")
    fi
  done < <(find_extension_ids "${roots[@]}" | LC_ALL=C sort -k1,1 -u)
  case ${#ids[@]} in
    0)
      printf 'No LinkSwift extension found. Enter its 32-letter ID from the extensions page: ' >&2
      IFS= read -r extension_id || exit 2
      ;;
    1)
      extension_id=${ids[0]}
      printf 'Detected LinkSwift %s\n' "$extension_id" >&2
      ;;
    *)
      printf 'Multiple LinkSwift extensions found:\n' >&2
      for i in "${!ids[@]}"; do
        printf '  %d. %s (%s)\n' "$((i+1))" "${ids[i]}" "${profiles[i]}" >&2
      done
      printf 'Select a number: ' >&2
      IFS= read -r choice || exit 2
      if [[ ! "$choice" =~ ^[1-9][0-9]{0,8}$ ]] || ((choice > ${#ids[@]})); then
        printf 'Invalid selection. Registration cancelled.\n' >&2
        exit 2
      fi
      extension_id=${ids[choice-1]}
      ;;
  esac
fi
if [[ ! "$extension_id" =~ ^[a-p]{32}$ ]]; then
  printf 'Extension ID must contain exactly 32 lowercase letters from a through p.\n' >&2
  exit 2
fi

if [[ "$platform" == Darwin ]]; then
  mkdir -p -- "$bin_dir"
  temporary=$(mktemp "$bin_dir/.linkswift-host.XXXXXX")
  cp -- "$binary" "$temporary"
  chmod 0755 "$temporary"
  xattr -d com.apple.quarantine "$temporary" 2>/dev/null || true
  mv -f -- "$temporary" "$installed_binary"
  temporary=
fi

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
  if command -v jq >/dev/null; then
    jq -cse --arg origin "chrome-extension://$extension_id/" '
      select(length == 1) | .[0].allowed_origins | arrays |
      select(all(.[]; type == "string" and test("^chrome-extension://[a-p]{32}/\\z"))) |
      if index($origin) then . else . + [$origin] end' < "$1" || {
        printf 'Cannot preserve allowed_origins in %s. Manifest unchanged.\n' "$1" >&2
        return 1
      }
    return
  elif command -v python3 >/dev/null; then
    python3 -I - "$1" "$extension_id" <<'PY'
import json, re, sys

try:
    with open(sys.argv[1], encoding='utf-8') as stream:
        origins = json.load(stream)['allowed_origins']
    if not isinstance(origins, list) or not all(re.fullmatch('chrome-extension://[a-p]{32}/', x) for x in origins):
        raise ValueError()
    origin = 'chrome-extension://' + sys.argv[2] + '/'
    print(json.dumps(origins if origin in origins else origins + [origin]))
except (OSError, ValueError, KeyError, TypeError, RecursionError):
    sys.exit('Cannot preserve allowed_origins in ' + sys.argv[1] + '. Manifest unchanged.')
PY
    return
  elif ! command -v node >/dev/null; then
    printf 'Cannot preserve allowed_origins without jq, Python 3 or Node.js. Leaving %s unchanged.\n' "$1" >&2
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
  if [[ "$replace" == false && -e "$manifest" ]]; then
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
  # ego lite also reads Chrome's registration. Keep each browser's existing grants separate.
  write_manifest "$ego_dir"
  write_manifest "$chrome_dir"
elif [[ "$browser" == all || "$browser" == chrome ]]; then
  write_manifest "$chrome_dir"
fi
if [[ "$browser" == all || "$browser" == chromium ]]; then
  write_manifest "$chromium_dir"
fi
if [[ "$browser" == all || "$browser" == edge ]]; then
  write_manifest "$edge_dir"
fi
if [[ "$browser" == all || "$browser" == brave ]]; then
  write_manifest "$brave_dir"
fi
if [[ "$browser" == ego || ( "$browser" == all && -n "$ego_dir" ) ]]; then
  # The classroom manifest pins its ID with a public key. Live unpacked IDs depend on the path.
  profile=live
  if [[ "$extension_id" == lakgfcambkjdcmijdbbphbnjicfcgpfo ]]; then profile=classroom; fi
  extension_dir="${engine_dir%/*}/packages/extension/dist-$profile"
  if [[ "$profile" == live && -f "${engine_dir%/*}/extension/manifest.json" ]]; then
    extension_dir="${engine_dir%/*}/extension"
  fi
  printf '\nego lite: extension directory for Load unpacked:\n%s\n' \
    "$extension_dir"
fi
