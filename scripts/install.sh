#!/bin/sh
# Installs or updates SFU Grade Hub on macOS and Linux, then starts it:
#   curl -fsSL https://raw.githubusercontent.com/Shadowqsy/sfu-grade-hub/main/scripts/install.sh | sh
# Your grades and settings live in your user data folder, so updating never touches them.
# Set SFU_GRADE_HUB_DIR to install somewhere other than ~/sfu-grade-hub.
set -eu

REPO="Shadowqsy/sfu-grade-hub"
DIR="${SFU_GRADE_HUB_DIR:-$HOME/sfu-grade-hub}"
TMP=""

fail() { echo "Error: $*" >&2; exit 1; }

release_zip_url() {
  url="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null |
    grep -o '"browser_download_url": *"[^"]*\.zip"' | head -n 1 | sed 's/.*"\(https[^"]*\)"$/\1/')" || url=""
  if [ -z "$url" ]; then
    # The API allows 60 requests an hour per network, which a campus can use up. This redirect has no such limit.
    tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null |
      sed -n 's#.*/releases/tag/##p')" || tag=""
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
  base="http://127.0.0.1:5174"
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
  if [ -e "$DIR/.git" ]; then
    fail "$DIR is a git checkout. Update it with git pull, or set SFU_GRADE_HUB_DIR to another folder."
  fi
  if [ -d "$DIR" ] && [ ! -f "$DIR/run.py" ] && [ -n "$(ls -A "$DIR")" ]; then
    fail "$DIR already exists and is not SFU Grade Hub. Set SFU_GRADE_HUB_DIR to another folder."
  fi

  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  url="$(release_zip_url)"
  if [ -z "$url" ]; then
    echo "No release was found, so the source code will be downloaded. It must be built with Node.js before it can start."
    url="https://github.com/$REPO/archive/refs/heads/main.zip"
  fi
  echo "Downloading $url"
  curl -fL --progress-bar "$url" -o "$TMP/hub.zip" || fail "the download failed."
  mkdir "$TMP/out"
  extract "$TMP/hub.zip" "$TMP/out"
  src="$(find "$TMP/out" -maxdepth 2 -name run.py -type f | head -n 1)"
  [ -n "$src" ] || fail "the download does not contain run.py."

  stop_running_copy
  mkdir -p "$DIR"
  # Remove old program files so none are left behind; .venv and .uv stay, so the next launch is quick.
  rm -rf "$DIR/scraper" "$DIR/dashboard/dist"
  cp -R "$(dirname "$src")/." "$DIR/"
  chmod +x "$DIR/Launch-Mac.command"
  rm -rf "$TMP"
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
