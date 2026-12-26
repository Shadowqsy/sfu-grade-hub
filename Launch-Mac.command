#!/usr/bin/env bash
# Double-click on macOS (also works on Linux) to start SFU Grade Hub.
cd "$(dirname "$0")" || exit 1

is_supported() {
  "$1" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1
}

pause() {
  if [ -t 0 ]; then read -r -p "Press Return to close. " _; fi
}

find_python() {
  local c path
  # .uv holds the Python this script may have downloaded on an earlier run.
  # Homebrew's python@3.x formulas install versioned names such as "python3.13" or "python3.12".
  for c in .venv/bin/python .uv/python/*/bin/python3 \
    /opt/homebrew/bin/python3 /usr/local/bin/python3 \
    /Library/Frameworks/Python.framework/Versions/Current/bin/python3 python3 \
    /opt/homebrew/bin/python3.13 /usr/local/bin/python3.13 \
    /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12 \
    python3.15 python3.14 python3.13 python3.12 python3.11 python3.10; do
    path="$(command -v "$c" 2>/dev/null)" || continue
    # Without Apple's command line tools, /usr/bin/python3 only opens an install prompt.
    if [ "$path" = /usr/bin/python3 ] && [ "$(uname)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then
      continue
    fi
    if is_supported "$path"; then
      PYTHON="$path"
      return 0
    fi
  done
  return 1
}

# Puts uv and Python 3.12 inside this folder. No admin rights, nothing else on the system changes.
download_python() {
  export UV_UNMANAGED_INSTALL="$PWD/.uv"
  export UV_PYTHON_INSTALL_DIR="$PWD/.uv/python"
  export UV_CACHE_DIR="$PWD/.uv/cache"
  export UV_PYTHON_PREFERENCE=only-managed
  mkdir -p .uv &&
    curl -fsSL --proto '=https' https://astral.sh/uv/0.14.0/install.sh -o .uv/install.sh &&
    sh .uv/install.sh &&
    rm -rf .venv &&
    .uv/uv venv --seed --python 3.12 .venv &&
    is_supported .venv/bin/python
}

if [ ! -f run.py ]; then
  echo "run.py is missing. Unzip the whole download and start this file from inside its folder."
  pause
  exit 1
fi

PYTHON=""
if ! find_python; then
  answer=n
  read -r -p "Python 3.10+ was not found. Download a self-contained Python 3.12 into this folder automatically via uv? [Y/n] " answer || answer=n
  case "$answer" in
    [Nn]*)
      echo
      echo "Install Python, then open this file again:"
      echo "  brew install python@3.12"
      echo "  or https://www.python.org/downloads/"
      pause
      exit 1
      ;;
  esac
  if ! download_python; then
    echo
    echo "The download did not finish. Check your internet connection and try again,"
    echo "or install Python from https://www.python.org/downloads/"
    pause
    exit 1
  fi
  PYTHON=.venv/bin/python
fi

"$PYTHON" run.py "$@"
status=$?
if [ "$status" -ne 0 ] && [ "$status" -ne 130 ]; then pause; fi
exit "$status"
