#!/bin/sh
# factory preflight: installs what factory needs on this Mac, sets up the repo, then checks the credentials.
#
#   On a fresh Mac:   sh packages/preflight/preflight.sh
#   Afterwards:       just preflight
#
#   --yes     install what's missing without asking
#   --check   no questions: print the checks and exit 1 if any failed (for scripts)
#
# Installs with Homebrew (https://brew.sh): bun (oven-sh/bun/bun), just, tmux, gh, and Claude Code (--cask claude-code).
# Git comes with the Xcode Command Line Tools. Nothing is installed without asking, unless --yes.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
YES=0
for arg in "$@"; do
  [ "$arg" = "--yes" ] && YES=1
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
todo() { printf '  \033[33m·\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

bold "factory preflight"

[ "$(uname -s)" = "Darwin" ] || die "factory runs on macOS (it keeps the ClickUp token in the keychain)."

# 1. Xcode Command Line Tools: git, and the compilers Homebrew needs. macOS shows its own install dialog.
if xcode-select -p >/dev/null 2>&1; then
  ok "Xcode Command Line Tools"
else
  todo "Xcode Command Line Tools: a macOS dialog opens; finish it and this goes on."
  xcode-select --install >/dev/null 2>&1 || true
  i=0
  until xcode-select -p >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -gt 720 ] && die "The Command Line Tools are still not installed after an hour. Run this again once they are."
    sleep 5
  done
  ok "Xcode Command Line Tools"
fi

# 2. Homebrew, found on PATH or at its default prefix (/opt/homebrew on Apple Silicon, /usr/local on Intel).
BREW=""
find_brew() {
  for b in "$(command -v brew 2>/dev/null || true)" /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -n "$b" ] && [ -x "$b" ]; then BREW=$b; return 0; fi
  done
  return 1
}
BREW_ON_PATH=0
command -v brew >/dev/null 2>&1 && BREW_ON_PATH=1
find_brew && eval "$("$BREW" shellenv)" || true

# 3. What's missing. Each line: the command to look for, then what to install.
MISSING=""
FORMULAE=""
CASKS=""
need() { # need <command> <label> <formula|cask:name>
  if command -v "$1" >/dev/null 2>&1; then
    ok "$2"
  else
    todo "$2: missing"
    MISSING="$MISSING $2"
    case $3 in
      cask:*) CASKS="$CASKS ${3#cask:}" ;;
      *) FORMULAE="$FORMULAE $3" ;;
    esac
  fi
}
if [ -n "$BREW" ]; then ok "Homebrew"; else todo "Homebrew: missing"; MISSING=" Homebrew"; fi
need bun "bun" "oven-sh/bun/bun"
need just "just" "just"
need tmux "tmux" "tmux"
need gh "GitHub CLI (gh)" "gh"
need claude "Claude Code" "cask:claude-code"

# 4. Install them, after asking.
if [ -n "$MISSING" ]; then
  echo
  echo "To install:$MISSING"
  if [ "$YES" -eq 0 ]; then
    [ -t 0 ] || die "Not a terminal: run again with --yes to install without asking."
    printf 'Install them now? [Y/n] '
    read -r answer
    case $answer in [nN]*) die "Nothing installed. factory needs them; run this again when you're ready." ;; esac
  fi
  if [ -z "$BREW" ]; then
    bold "Installing Homebrew (it asks for your password)"
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    find_brew || die "Homebrew installed, but brew was not found at /opt/homebrew or /usr/local."
    eval "$("$BREW" shellenv)"
  fi
  if [ -n "$FORMULAE" ]; then
    bold "brew install$FORMULAE"
    # shellcheck disable=SC2086
    "$BREW" install $FORMULAE
  fi
  if [ -n "$CASKS" ]; then
    bold "brew install --cask$CASKS"
    # shellcheck disable=SC2086
    "$BREW" install --cask $CASKS
  fi
  if [ "$BREW_ON_PATH" -eq 0 ]; then
    echo
    echo "Homebrew isn't on your shell's PATH yet. Add this line to ~/.zprofile, then open a new terminal:"
    echo "  eval \"\$($BREW shellenv)\""
  fi
fi

# 5. The repo: the task-click-up submodule, then the packages.
cd "$ROOT"
if [ -e .git ]; then
  git submodule update --init
  ok "submodule"
fi
bun install
ok "packages"

# 6. The rest: ~/.factory, then the credentials (asks about each one that is missing).
exec bun packages/preflight/src/main.ts "$@"
