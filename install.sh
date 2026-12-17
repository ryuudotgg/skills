#!/bin/sh
set -eu

R=$(CDPATH='' cd -P "$(dirname "$0")" && pwd -P)
path_bun=$(command -v bun || true)
bun=
reason=
for candidate in "$path_bun" "${HOME-}/.local/share/renga/bin/bun" "${HOME-}/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
  [ -x "$candidate" ] || continue
  if reason=$("$candidate" --no-env-file -e 'const required = (await Bun.file(process.argv[1]).json()).engines.bun; if (!Bun.semver.satisfies(Bun.version, required)) { console.log("install.sh: Bun", required, "required, found", Bun.version); process.exit(1); }' "$R/package.json" </dev/null 2>/dev/null); then
    bun=$candidate
    if [ "$bun" != "$path_bun" ]; then
      PATH=${candidate%/*}:$PATH
      export PATH
    fi
    break
  fi
done

if [ -z "$bun" ]; then
  printf '%s\n' "${reason:-install.sh: Bun 1.4.0 or newer is required: curl -fsSL https://bun.sh/install | bash}" >&2
  exit 1
fi

if ! output=$("$bun" install --cwd "$R" --frozen-lockfile --ignore-scripts --production --filter @renga/cli 2>&1); then
  printf '%s\n' "$output" 'install.sh: could not install the dependencies' >&2
  exit 1
fi

brief_setup() {
  [ -t 1 ] && [ -z "${CI+x}" ] || return 1
  selected=
  for flag do
    case "$flag" in
      --verbose) return 1 ;;
      --agents|--agents=*) selected=yes ;;
    esac
  done

  [ -n "$selected" ] || { [ -t 0 ] && { [ "$#" -eq 0 ] || [ "$1" = --advanced ]; }; }
}

"$R/skills/playbook/bin/renga" install "$@" || exit
if [ -z "${RENGA_UPDATE_FETCHES_DASHBOARD-}" ] && command -v gh >/dev/null 2>&1; then
  if brief_setup "$@"; then
    "$R/skills/playbook/bin/renga" dash fetch 2>/dev/null || :
  else
    "$R/skills/playbook/bin/renga" dash fetch || :
  fi
fi
