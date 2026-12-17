#!/bin/sh
set -eu

repository=https://github.com/ryuudotgg/skills.git
latest_release=https://github.com/ryuudotgg/skills/releases/latest
command_line='curl -fsSL https://renga.ryuu.gg/install | sh'
bun_version=1.4.4
staging=
download=

say() {
  printf 'renga install: %s\n' "$*" >&2
}

fail() {
  say "$@"
  exit 1
}

usage() {
  printf '%s\n' "usage: $command_line [-s -- --agents codex,claude,opencode | -s -- --advanced]" >&2
  exit 2
}

cleanup() {
  if [ -n "$staging" ]; then
    rm -rf "$staging"
  fi

  if [ -n "$download" ]; then
    rm -rf "$download"
  fi
}

physical() {
  (CDPATH='' cd -P "$1" 2>/dev/null && pwd -P)
}

trusted_origin() {
  printf '%s\n' "$1" | grep -Eiq '^(https://github\.com/|ssh://git@github\.com/|git@github\.com:)ryuudotgg/(renga|skills)(\.git)?/?$'
}

supports_agents() {
  grep -Fq -- '--agents'
}

parse() {
  agents=
  advanced=
  case $# in
    0) return 0 ;;
    1)
      case $1 in
        --advanced) advanced=1; return 0 ;;
        --agents=?*) agents=${1#--agents=} ;;
        *) usage ;;
      esac
      ;;
    2)
      [ "$1" = --agents ] || usage
      agents=$2
      ;;
    *) usage ;;
  esac

  seen=,
  remaining=$agents,
  while [ -n "$remaining" ]; do
    agent=${remaining%%,*}
    remaining=${remaining#*,}
    case $agent in
      codex | claude | opencode) ;;
      *) usage ;;
    esac

    case $seen in
      *",$agent,"*) usage ;;
    esac
    seen=$seen$agent,
  done
}

cannot_ask() {
  if [ -n "$advanced" ]; then
    fail "--advanced asks questions, but $1. Run it from a terminal, or pick agents up front: $command_line -s -- --agents codex,claude,opencode"
  fi

  fail "setup asks which agents to set up, but $1. Name them instead, keeping the ones you use: $command_line -s -- --agents codex,claude,opencode"
}

choose_input() {
  if [ -n "$agents" ]; then
    input=/dev/null
    return 0
  fi

  if [ -n "${CI+set}" ]; then
    cannot_ask 'CI is set'
  elif [ -t 0 ]; then
    input=
  elif (: </dev/tty) 2>/dev/null; then
    input=/dev/tty
  else
    cannot_ask 'there is no terminal'
  fi

  [ -t 1 ] || cannot_ask 'its output is not a terminal'
}

refuse_foreign_installation() {
  skills=${AGENTS_DIR:-$HOME/.agents/skills}
  playbook=$skills/playbook
  [ -L "$playbook" ] || return 0

  linked=$(physical "$playbook/../..") || return 0
  [ -f "$linked/install.sh" ] && [ -f "$linked/skills/playbook/bin/renga" ] || return 0
  [ "$linked" != "$(physical "$repo" || printf '%s' "$repo")" ] || return 0

  fail "Renga is already installed from $linked, and $playbook links there, so this setup leaves those links alone. Run $linked/install.sh to set up agents from that checkout, and keep that checkout in place"
}

reusable_checkout() {
  [ -d "$repo" ] && [ ! -L "$repo" ] || return 1

  top=$(git -C "$repo" rev-parse --show-toplevel 2>/dev/null </dev/null) || return 1
  [ "$(physical "$top")" = "$(physical "$repo")" ] || return 1

  origin=$(git -C "$repo" config --get-all remote.origin.url </dev/null) || return 1
  [ "$(printf '%s\n' "$origin" | wc -l | tr -d ' ')" = 1 ] && trusted_origin "$origin" && [ -f "$repo/install.sh" ]
}

check_reused_checkout() {
  if ! supports_agents 2>/dev/null <"$repo/packages/cli/src/areas/install.ts"; then
    fail "the checkout at $repo predates this setup. Run $repo/skills/playbook/bin/renga update, then rerun: $command_line"
  fi

  say "using the existing checkout at $repo"
}

claim_repo_path() {
  if [ -L "$repo" ] || { [ -e "$repo" ] && [ ! -d "$repo" ]; }; then
    fail "$repo exists and is not a Renga checkout. Move it aside and rerun: $command_line"
  fi

  if [ -d "$repo" ]; then
    rmdir "$repo" 2>/dev/null || fail "$repo exists and is not a Renga checkout. Move it aside and rerun: $command_line"
  fi
}

resolve_release() {
  command -v curl >/dev/null 2>&1 || fail 'curl is required to download Renga'

  release=$(curl -fsSIL -o /dev/null -w '%{url_effective}' "$latest_release" </dev/null) || fail "cannot read the latest Renga release from GitHub. Check the connection and rerun: $command_line"
  tag=${release##*/}
  printf '%s\n' "$tag" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || fail 'the latest Renga release has no version tag'
}

stage_checkout() {
  mkdir -p "$share" || fail "cannot create $share"
  staging=$(mktemp -d "$share/.repo.XXXXXX") || fail "cannot create a directory in $share"

  say "downloading Renga $tag"
  git -c init.defaultBranch=main init --quiet "$staging" </dev/null || fail 'git init failed'
  git -C "$staging" remote add origin "$repository" </dev/null || fail 'git remote add failed'
  git -C "$staging" fetch --quiet --no-tags origin '+refs/heads/main:refs/remotes/origin/main' "+refs/tags/$tag:refs/tags/$tag" </dev/null || fail "cannot download Renga $tag. Check the connection and rerun: $command_line"

  commit=$(git -C "$staging" rev-parse --verify --quiet "refs/tags/$tag^{commit}" </dev/null) || fail "$tag does not name a commit"
  git -C "$staging" merge-base --is-ancestor "$commit" refs/remotes/origin/main </dev/null || fail "$tag is not on main"

  version=$(git -C "$staging" show "$commit:package.json" </dev/null | sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [ "$version" = "${tag#v}" ] || fail "$tag is not version ${tag#v}"

  if ! git -C "$staging" show "$commit:packages/cli/src/areas/install.ts" </dev/null 2>/dev/null | supports_agents; then
    fail "the latest release, $tag, predates this setup command. Try again after the next release: $command_line"
  fi

  git -C "$staging" checkout --quiet -B main "$commit" </dev/null || fail "cannot check out $tag"
  git -C "$staging" branch --quiet --set-upstream-to=origin/main main </dev/null || fail 'cannot track origin/main'
}

bun_suits() {
  "$1" --no-env-file -e 'const { engines } = await Bun.file(process.argv[1]).json(); process.exit(Bun.semver.satisfies(Bun.version, engines.bun) ? 0 : 1)' "${staging:-$repo}/package.json" </dev/null >/dev/null 2>&1
}

bun_target() {
  case $(uname -s) in
    Darwin) system=darwin ;;
    Linux) system=linux ;;
    *) return 1 ;;
  esac

  case $(uname -m) in
    arm64 | aarch64) machine=aarch64 ;;
    x86_64 | amd64) machine=x64 ;;
    *) return 1 ;;
  esac

  if [ "$system.$machine" = darwin.x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
    machine=aarch64
  fi

  target=$system-$machine
  if [ "$system" = linux ] && [ -f /etc/alpine-release ]; then
    target=$target-musl
  fi

  if [ "$machine" = x64 ]; then
    case $system in
      darwin) sysctl -a 2>/dev/null | grep machdep.cpu | grep -q AVX2 || target=$target-baseline ;;
      linux) grep -q avx2 /proc/cpuinfo 2>/dev/null || target=$target-baseline ;;
    esac
  fi

  printf '%s\n' "$target"
}

bun_digest() {
  case $1 in
    darwin-aarch64) echo c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510 ;;
    darwin-x64) echo 50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e ;;
    darwin-x64-baseline) echo d4a155adfbfd09155eb3ba05c9e3a544f39297d7a68616d3c7759f67ab5c47dc ;;
    linux-aarch64) echo baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e ;;
    linux-aarch64-musl) echo 57f01b02ac7113c61c935f28f38c2eab849e3c970dab21f8b640a87b1ef65009 ;;
    linux-x64) echo bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c ;;
    linux-x64-baseline) echo e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76 ;;
    linux-x64-musl) echo a5a8ccc5e74dcb883fe974f125a7bdb3b41e5195ed1b870e73f17effd3eb2b2d ;;
    linux-x64-musl-baseline) echo 6e9c37098b293920aed28bfb51ab240e26d23bfdd9bbfecb3ad428ac166549bc ;;
    *) return 1 ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" | cut -d ' ' -f 1
  else
    return 1
  fi
}

download_bun() {
  target=$(bun_target) || fail "no Bun build for $(uname -s) $(uname -m). Install a compatible Bun build, then rerun: $command_line"
  expected=$(bun_digest "$target") || fail "no Bun build for $target. Install a compatible Bun build, then rerun: $command_line"
  command -v curl >/dev/null 2>&1 || fail 'curl is required to download Bun'
  command -v unzip >/dev/null 2>&1 || fail "unzip is required to unpack Bun. Install unzip or a compatible Bun build, then rerun: $command_line"

  mkdir -p "$share/bin" || fail "cannot create $share/bin"
  download=$(mktemp -d "$share/.bun.XXXXXX") || fail "cannot create a directory in $share"

  say "downloading Bun $bun_version for Renga into $share/bin"
  curl -fsSL -o "$download/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/bun-$target.zip" </dev/null || fail "cannot download Bun $bun_version. Check the connection and rerun: $command_line"

  actual=$(sha256 "$download/bun.zip") || fail 'sha256sum, shasum or openssl is required to verify Bun'
  [ "$actual" = "$expected" ] || fail "the Bun download does not match its pinned checksum, so it was discarded. Rerun later: $command_line"

  unzip -q "$download/bun.zip" -d "$download" </dev/null || fail 'cannot unpack Bun'
  chmod 755 "$download/bun-$target/bun" || fail 'cannot unpack Bun'
  [ "$("$download/bun-$target/bun" --version 2>/dev/null </dev/null)" = "$bun_version" ] || fail "the downloaded Bun is not $bun_version"

  bun_suits "$download/bun-$target/bun" || fail "Bun $bun_version is too old for this release. Install a compatible Bun and rerun: $command_line"
  binary=$share/bin/bun-$bun_version-$target
  if [ -e "$binary" ] || [ -L "$binary" ]; then
    if [ -L "$binary" ] || [ ! -f "$binary" ] || [ ! -x "$binary" ] || ! cmp -s "$download/bun-$target/bun" "$binary"; then
      fail "cannot replace $binary. Move it aside and rerun: $command_line"
    fi
  else
    mv "$download/bun-$target/bun" "$binary" || fail "cannot place Bun in $share/bin"
  fi

  ln -sf "$binary" "$bun" || fail "cannot link Bun for agent sessions in $share/bin"
}

find_bun() {
  bun=$share/bin/bun
  if [ -e "$bun" ] && [ ! -L "$bun" ] && [ ! -x "$bun" ]; then
    fail "$bun is not executable. Move it aside and rerun: $command_line"
  fi

  if [ -x "$bun" ] && bun_suits "$bun"; then
    return 0
  fi

  if [ -e "$bun" ] && [ ! -L "$bun" ]; then
    fail "$bun is incompatible with this release. Move it aside and rerun: $command_line"
  fi

  for candidate in "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun"; do
    case "$candidate" in
      /*) ;;
      *) continue ;;
    esac

    if [ -x "$candidate" ] && bun_suits "$candidate"; then
      mkdir -p "$share/bin"
      ln -sf "$candidate" "$bun" || fail "cannot link Bun for agent sessions in $share/bin"
      return 0
    fi
  done

  download_bun
}

place_checkout() {
  [ -n "$staging" ] || return 0
  [ ! -e "$repo" ] && [ ! -L "$repo" ] || fail "$repo appeared while Renga was downloading. Rerun: $command_line"
  mv "$staging" "$repo" || fail "cannot move the checkout to $repo"
  staging=
}

main() {
  parse "$@"
  choose_input
  case ${HOME-} in
    /*) ;;
    *) fail 'HOME must be an absolute path' ;;
  esac
  command -v git >/dev/null 2>&1 || fail 'git is required. Install git, then rerun'

  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
  GIT_TERMINAL_PROMPT=0
  export GIT_TERMINAL_PROMPT
  share=$HOME/.local/share/renga
  repo=$share/repo
  if [ -L "$share/bin" ] || [ -d "$share/bin/bun" ]; then
    fail "cannot place Bun safely in $share/bin"
  fi

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  refuse_foreign_installation
  if reusable_checkout; then
    check_reused_checkout
  else
    claim_repo_path
    resolve_release
    stage_checkout
  fi

  find_bun
  place_checkout

  if [ -n "$agents" ]; then
    set -- --agents "$agents"
  elif [ -n "$advanced" ]; then
    set -- --advanced
  else
    set --
  fi

  PATH=${bun%/*}:$PATH
  export PATH
  if [ -n "$input" ]; then
    "$repo/install.sh" "$@" <"$input"
  else
    "$repo/install.sh" "$@"
  fi
}

main "$@"
