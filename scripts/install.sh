#!/bin/sh
# Installs or updates SFU Grade Hub on macOS and Linux, then starts it:
#   curl -fsSL https://raw.githubusercontent.com/Shadowqsy/sfu-grade-hub/main/scripts/install.sh | sh
# Your grades and settings live in your user data folder, so updating never touches them.
# Set SFU_GRADE_HUB_DIR to install somewhere other than ~/sfu-grade-hub.
# Set SFU_GRADE_HUB_PORT if the running copy uses a port other than 5174.
set -eu

REPO="Shadowqsy/sfu-grade-hub"
DIR="${SFU_GRADE_HUB_DIR:-$HOME/sfu-grade-hub}"
PORT="${SFU_GRADE_HUB_PORT:-5174}"
TMP=""
STAGE=""

fail() { echo "Error: $*" >&2; exit 1; }

cleanup() {
  [ -n "$TMP" ] && rm -rf "$TMP"
  [ -n "$STAGE" ] && rm -rf "$STAGE"
  TMP=""
  STAGE=""
}

release_zip_url() {
  url="$(curl -fsSL --proto '=https' "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null |
    grep -o '"browser_download_url": *"[^"]*\.zip"' | head -n 1 | sed 's/.*"\(https[^"]*\)"$/\1/')" || url=""
  if [ -z "$url" ]; then
    # The API allows 60 requests an hour per network, which a campus can use up. This redirect has no such limit.
    tag="$(curl -fsSLI --proto '=https' -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null |
      sed -n 's#.*/releases/tag/\([^/?#]*\).*#\1#p')" || tag=""
    [ -z "$tag" ] || url="https://github.com/$REPO/releases/download/$tag/sfu-grade-hub-$tag.zip"
  fi
  echo "$url"
}

extract() {
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$1" -d "$2"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$1" "$2"
  else
    fail "unzip is needed. Install it (for example: sudo apt install unzip) and try again."
  fi
}

# A running copy would keep serving the old version.
stop_running_copy() {
  base="http://127.0.0.1:$PORT"
  case "$(curl -fsS --noproxy '*' --max-time 2 "$base/api/health" 2>/dev/null)" in
    *sfu-grade-hub*)
      echo "Stopping the copy that is running ..."
      curl -fsS --noproxy '*' --max-time 5 -X POST -H 'Content-Type: application/json' -d '{}' \
        "$base/api/shutdown" >/dev/null 2>&1 || echo "Could not stop it. Use Stop server in the app, then start it again."
      ;;
  esac
}

main() {
  command -v curl >/dev/null 2>&1 || fail "curl is needed."
  case "$PORT" in
    ''|*[!0-9]*) fail "SFU_GRADE_HUB_PORT must be a port number between 1 and 65535." ;;
  esac
  port_num="$(printf '%s' "$PORT" | sed 's/^0*//')"
  [ -n "$port_num" ] && [ "${#port_num}" -le 5 ] && [ "$port_num" -ge 1 ] && [ "$port_num" -le 65535 ] ||
    fail "SFU_GRADE_HUB_PORT must be a port number between 1 and 65535."
  PORT="$port_num"
  if [ -e "$DIR/.git" ]; then
    fail "$DIR is a git checkout. Update it with git pull, or set SFU_GRADE_HUB_DIR to another folder."
  fi
  if [ -d "$DIR" ] && [ -n "$(ls -A "$DIR")" ] && { [ ! -f "$DIR/run.py" ] || [ ! -f "$DIR/scraper/server_auth.py" ]; }; then
    fail "$DIR already exists and is not SFU Grade Hub. Set SFU_GRADE_HUB_DIR to another folder."
  fi

  TMP="$(mktemp -d)"
  trap cleanup EXIT
  url="$(release_zip_url)"
  if [ -z "$url" ]; then
    echo "No release was found, so the source code will be downloaded. It must be built with Node.js before it can start."
    url="https://github.com/$REPO/archive/refs/heads/main.zip"
  fi
  case "$url" in
    "https://github.com/$REPO/"*)
      case "$url" in *..*) fail "refusing to download from untrusted URL: $url" ;; esac
      ;;
    *) fail "refusing to download from untrusted URL: $url" ;;
  esac
  echo "Downloading $url"
  curl -fL --proto '=https' --progress-bar "$url" -o "$TMP/hub.zip" || fail "the download failed."
  mkdir "$TMP/out"
  extract "$TMP/hub.zip" "$TMP/out"
  src="$(find "$TMP/out" -maxdepth 2 -name run.py -type f | head -n 1)"
  [ -n "$src" ] || fail "the download does not contain run.py."
  src_dir="$(dirname "$src")"
  [ -f "$src_dir/scraper/server_auth.py" ] || fail "the download is missing scraper/server_auth.py."

  stop_running_copy
  mkdir -p "$DIR"
  STAGE="$(mktemp -d "$DIR/.install-stage.XXXXXX")"
  cp -R "$src_dir/." "$STAGE/"
  chmod +x "$STAGE/Launch-Mac.command"

  # Swap scraper/ and dashboard/dist/ from the same-filesystem staging dir so an
  # interrupted copy cannot leave the install un-updatable; .venv and .uv stay.
  if [ -d "$DIR/scraper" ]; then
    mv "$DIR/scraper" "$STAGE/.old-scraper"
  fi
  if ! mv "$STAGE/scraper" "$DIR/scraper"; then
    [ -d "$STAGE/.old-scraper" ] && mv "$STAGE/.old-scraper" "$DIR/scraper"
    fail "could not replace scraper/."
  fi
  rm -rf "$STAGE/.old-scraper"

  if [ -d "$DIR/dashboard/dist" ]; then
    mv "$DIR/dashboard/dist" "$STAGE/.old-dist"
  fi
  if [ -d "$STAGE/dashboard/dist" ]; then
    mkdir -p "$DIR/dashboard"
    if ! mv "$STAGE/dashboard/dist" "$DIR/dashboard/dist"; then
      [ -d "$STAGE/.old-dist" ] && mv "$STAGE/.old-dist" "$DIR/dashboard/dist"
      fail "could not replace dashboard/dist/."
    fi
  fi
  rm -rf "$STAGE/.old-dist"
  rmdir "$STAGE/dashboard" 2>/dev/null || true

  cp -R "$STAGE/." "$DIR/"
  cleanup
  trap - EXIT

  echo "Installed in $DIR"
  cd "$DIR"
  # With "curl | sh", standard input is this script, so read answers from the terminal.
  if (: </dev/tty) 2>/dev/null; then
    exec ./Launch-Mac.command </dev/tty
  fi
  exec ./Launch-Mac.command
}

main
