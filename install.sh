#!/bin/sh
set -eu

R=$(CDPATH='' cd -P "$(dirname "$0")" && pwd -P)
bun=$(command -v bun || true)
private=${HOME-}/.local/share/renga/bin/bun
if [ -x "$private" ] && [ -n "$bun" ] && [ ! "$bun" -ef "$private" ]; then
  if ! "$bun" --no-env-file -e 'const { engines } = await Bun.file(process.argv[1]).json(); process.exit(Bun.semver.satisfies(Bun.version, engines.bun) ? 0 : 1)' "$R/package.json" >/dev/null 2>&1; then
    bun=
  fi
fi

if [ -z "$bun" ]; then
  for candidate in "$private" "${HOME-}/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
    if [ -x "$candidate" ]; then
      bun=$candidate
      PATH=${candidate%/*}:$PATH
      export PATH
      break
    fi
  done
fi

if [ -z "$bun" ]; then
  printf '%s\n' 'install.sh: Bun 1.4.0 or newer is required: curl -fsSL https://bun.sh/install | bash' >&2
  exit 1
fi

"$bun" --no-env-file -e 'const required = (await Bun.file(process.argv[1]).json()).engines.bun; if (!Bun.semver.satisfies(Bun.version, required)) { console.error("install.sh: Bun", required, "required, found", Bun.version); process.exit(1); }' "$R/package.json"

if ! output=$("$bun" install --cwd "$R" --frozen-lockfile --ignore-scripts --production --filter @renga/cli 2>&1); then
  printf '%s\n' "$output" 'install.sh: could not install the dependencies' >&2
  exit 1
fi

"$R/skills/playbook/bin/renga" install "$@" || exit
if [ -z "${RENGA_UPDATE_FETCHES_DASHBOARD-}" ] && command -v gh >/dev/null 2>&1; then
  "$R/skills/playbook/bin/renga" dash fetch || :
fi
