#!/bin/sh
set -eu

fail() {
  printf 'verify-generations: %s\n' "$1" >&2
  exit 1
}

say() {
  printf 'verify-generations: %s\n' "$1"
}

checkout=$(git rev-parse --show-toplevel) || fail 'run it from a checkout of the renga repository'
bun=$(command -v bun) || fail 'Bun 1.4.0 or newer must be on PATH'
# The tree speaks protocol 2 alone, so the history stage runs the last commit that still speaks protocol 1.
history_ref=${GENERATIONS_HISTORY:-628b0d93b1d40d1dcfdf592b70da64ba3a6d4b44}
git -C "$checkout" rev-parse --verify --quiet "$history_ref^{commit}" >/dev/null ||
  fail "no commit $history_ref in this checkout, fetch it or set GENERATIONS_HISTORY"

mkdir -p "/tmp/plans-${PLAN_ID:-verify}"
root=$(mktemp -d "/tmp/plans-${PLAN_ID:-verify}/generations.XXXXXX")
hub_pid=
join_pid=

stop_hub() {
  [ -n "$hub_pid" ] || return 0
  kill "$hub_pid" 2>/dev/null || true
  wait "$hub_pid" 2>/dev/null || true
  hub_pid=
}

finish() {
  if [ -n "$join_pid" ]; then
    kill "$join_pid" 2>/dev/null || true
    wait "$join_pid" 2>/dev/null || true
  fi
  stop_hub
  if [ "${GENERATIONS_KEEP:-}" = 1 ]; then
    printf 'verify-generations: kept %s\n' "$root" >&2
  else
    rm -rf "$root"
  fi
}

trap finish EXIT
trap 'exit 130' INT TERM

log=$root/hub.log
mkdir -p "$root/hub" "$root/history"

git -C "$checkout" archive "$history_ref" | tar -x -C "$root/history"
(cd "$root/history" && "$bun" install --frozen-lockfile >"$root/install.out" 2>&1) ||
  fail "could not install $history_ref: $(cat "$root/install.out")"

tree=$root/history

port=$("$bun" -e 'const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); process.stdout.write(String(server.port)); server.stop(true)')
url=http://127.0.0.1:$port

entries() {
  "$bun" -e '
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1], { readonly: true });
    console.log(db.query("SELECT count(*) FROM membership").values()[0][0]);
    db.close();
  ' "$root/hub/hub.db"
}

start_hub() {
  : >"$log"
  HUB_DATA=$root/hub HUB_LISTEN=127.0.0.1:$port HUB_PROTOCOL_MAX=$1 \
    "$bun" "$tree/apps/hub/src/main.ts" >>"$log" 2>&1 &
  hub_pid=$!

  tries=0
  until curl -fsS "$url/v1/version" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 100 ] || fail "the hub did not start, its log reads: $(cat "$log")"
    kill -0 "$hub_pid" 2>/dev/null || fail "the hub exited, its log reads: $(cat "$log")"
    sleep 0.1
  done
}

store() {
  name=$1
  dir=$root/$name
  mkdir -p "$dir/home" "$dir/plans/Skills/done"
  printf 'id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote\n' >"$dir/plans/Skills/index.tsv"
  printf 'ts\tproject\tid\tevent\tdetail\n' >"$dir/plans/log.tsv"
}

as() (
  dir=$root/$1
  shift
  exec env -u RENGA_CONF HOME="$dir/home" PLANS_DIR="$dir/plans" HUB_URL="$url" HUB_NETWORK=local \
    HUB_KEYS=file "$tree/skills/playbook/bin/renga" "$@"
)

requests() {
  grep -E '^(GET|POST|PUT|DELETE) ' "$log" || true
}

markers() {
  "$bun" -e '
    import { Database } from "bun:sqlite";
    const [hub, ...stores] = process.argv.slice(1);
    const seen = new Map();
    const note = (where, bytes) => {
      if (bytes === null || bytes === undefined) return;
      const key = `${where} marker ${new Uint8Array(bytes)[0]}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    };
    const read = (path, query, where) => {
      const db = new Database(path, { readonly: true });
      for (const row of db.query(query).values()) note(where, row[0]);
      db.close();
    };
    read(hub, "SELECT envelope FROM events", "hub events");
    read(hub, "SELECT envelope FROM blobs", "hub blobs");
    read(hub, "SELECT entry FROM membership", "hub entries");
    for (const path of stores) {
      read(path, "SELECT envelope FROM events WHERE envelope IS NOT NULL", "store events");
      read(path, "SELECT entry FROM membership", "store entries");
    }
    for (const [key, count] of [...seen].sort()) console.log(`${key} ${count}`);
  ' "$root/hub/hub.db" "$root/a/plans/plans.db" "$root/b/plans/plans.db"
}

leases() {
  "$bun" -e '
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1], { readonly: true });
    for (const row of db.query("SELECT key, holder, acquired, expires FROM leases ORDER BY key").values()) console.log(row.join(" "));
    db.close();
  ' "$root/hub/hub.db"
}

synced() {
  as "$1" hub sync >"$root/sync.out" 2>&1 || fail "store $1 could not sync: $(cat "$root/sync.out")"
}

holds() {
  for name in a b; do
    grep -q "^$1	$2	" "$root/$name/plans/Skills/index.tsv" || fail "store $name does not hold row $1 $2"
  done
}

quarantined() {
  "$bun" -e '
    import { Database } from "bun:sqlite";
    let total = 0;
    for (const path of process.argv.slice(1)) {
      const db = new Database(path, { readonly: true });
      total += db.query("SELECT count(*) FROM events WHERE quarantined IS NOT NULL").values()[0][0];
      db.close();
    }
    console.log(total);
  ' "$root/a/plans/plans.db" "$root/b/plans/plans.db"
}

say "history: $history_ref runs a hub held at protocol 1, two stores enroll, write and sync"

start_hub 1
[ "$(curl -fsS "$url/v1/version" | "$bun" -e 'process.stdout.write(String(JSON.parse(await Bun.stdin.text()).max))')" = 1 ] ||
  fail 'the held hub does not report max 1'

code=$(sed -n 's/^init code //p' "$log")
[ -n "$code" ] || fail 'the hub printed no init code'

store a
store b
as a plans import >/dev/null
as b plans import >/dev/null
as a hub init "$url" --code "$code" --label A >"$root/a-init.out" 2>&1 || fail "hub init failed: $(cat "$root/a-init.out")"

as a hub invite --label B --no-wait >"$root/invite.out" 2>&1 || fail "hub invite failed: $(cat "$root/invite.out")"
line=$(sed -n "s|^renga hub join $url ||p" "$root/invite.out")
[ -n "$line" ] || fail "hub invite printed no join line: $(cat "$root/invite.out")"

as b hub join "$url" "$line" >"$root/b-join.out" 2>&1 &
join_pid=$!
tries=0
while kill -0 "$join_pid" 2>/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || fail 'the join did not finish'
  as a hub sync >/dev/null 2>&1 || true
  sleep 0.5
done
joined=0
wait "$join_pid" || joined=$?
join_pid=
[ "$joined" = 0 ] || fail "hub join failed: $(cat "$root/b-join.out")"
grep -qx enrolled "$root/b-join.out" || fail "the join did not print enrolled: $(cat "$root/b-join.out")"

as a plans add Skills from-a P2 S >/dev/null 2>&1 || fail 'store a could not write an event'
printf -- '---\nid: 001\nslug: from-a\nproject: Skills\npri: P2\neffort: S\nsurface: the verify fixture\n---\n\n# 001 from-a\n\nwritten under generation 1\n' >"$root/a/plans/Skills/001-from-a.md"
as a plans lint Skills 001 >"$root/lint.out" 2>&1 || fail "store a could not lint the plan file it wrote: $(cat "$root/lint.out")"
synced a
synced b
as b plans add Skills from-b P2 S >/dev/null 2>&1 || fail 'store b could not write an event'
synced b
synced a
holds 001 from-a
holds 002 from-b
as b plans show Skills 001 2>&1 | grep -q 'written under generation 1' || fail 'store b cannot read the plan file store a wrote'
as a plans pin Skills 001 >"$root/pin.out" 2>&1 || fail "store a could not pin 001: $(cat "$root/pin.out")"
as b plans pin Skills 001 >"$root/pin-held.out" 2>&1 && fail 'store b pinned 001 while store a holds it'
grep -q '^pin 001 refused: held by A since ' "$root/pin-held.out" || fail "store b's pin of 001 does not name store a: $(cat "$root/pin-held.out")"
leases >"$root/leases.pinned"
cut -d ' ' -f 1-3 "$root/leases.pinned" >"$root/leases.before"
[ "$(wc -l <"$root/leases.before" | tr -d ' ')" = 1 ] || fail "the hub holds $(wc -l <"$root/leases.before" | tr -d ' ') leases after one pin, not 1"

spoken=$(requests | awk '{ print $NF }' | sort -u)
[ "$spoken" = 1 ] || fail "the held hub logged requests under protocols: $(printf '%s' "$spoken" | tr '\n' ' ')"
[ "$(quarantined)" = 0 ] || fail 'a store quarantined events in the history stage'

markers >"$root/markers.out"
grep -q '^hub events marker 1 ' "$root/markers.out" || fail 'the hub holds no events'
grep -q '^hub blobs marker 1 ' "$root/markers.out" || fail 'the hub holds no blobs'
grep -q '^store entries marker 1 ' "$root/markers.out" || fail 'the stores hold no membership entries'
if grep -v ' marker 1 ' "$root/markers.out" | grep -q .; then
  fail "an artifact carries another marker than 1: $(grep -v ' marker 1 ' "$root/markers.out" | tr '\n' ' ')"
fi
say "history: $(requests | wc -l | tr -d ' ') requests under protocol 1, no quarantine, every artifact at marker 1"

"$bun" -e '
  import { Database } from "bun:sqlite";
  const db = new Database(process.argv[1], { readonly: true });
  for (const [id] of db.query("SELECT id FROM events ORDER BY hub_seq").values()) console.log(id);
  db.close();
' "$root/hub/hub.db" >"$root/history.ids"

say 'wire: the tree takes over the hub and both stores, which sync'

stop_hub
tree=$checkout
start_hub ''
[ "$(curl -fsS "$url/v1/version" | "$bun" -e 'process.stdout.write(String(JSON.parse(await Bun.stdin.text()).max))')" = 2 ] ||
  fail 'the hub without the hold does not report max 2'
: >"$log"

held_entries=$(entries)
synced a
cp "$root/sync.out" "$root/switching.out"
as a plans add Skills from-wire P2 S >/dev/null 2>&1 || fail 'store a could not write an event over protocol 2'
synced a
synced b
holds 003 from-wire

after=$(requests | grep -v '^GET /v1/version ' || true)
printf '%s\n' "$after" | grep -q '^POST /v1/events 2' || fail 'no event was pushed over protocol 2'
spoken=$(printf '%s\n' "$after" | awk '{ print $NF }' | sort -u)
[ "$spoken" = 2 ] || fail "requests after the version request spoke protocols: $(printf '%s' "$spoken" | tr '\n' ' ')"
if printf '%s\n' "$after" | awk '$3 !~ /^2/' | grep -q .; then
  fail "the hub refused requests over protocol 2: $(printf '%s\n' "$after" | awk '$3 !~ /^2/' | tr '\n' ' ')"
fi
[ "$(quarantined)" = 0 ] || fail 'a store quarantined events in the wire stage'
say "wire: $(printf '%s\n' "$after" | wc -l | tr -d ' ') requests after the version request, all under protocol 2"

say 'switch: that sync switched the vault, both stores write marker 2 and read the history'

grep -qx 'vault now at generation 2' "$root/switching.out" ||
  fail "the switching sync did not print vault now at generation 2: $(cat "$root/switching.out")"

switched=$("$bun" -e '
  import { Database } from "bun:sqlite";
  const db = new Database(process.argv[1], { readonly: true });
  const markers = db.query("SELECT entry FROM membership ORDER BY position").values().map(([entry]) => new Uint8Array(entry)[0]);
  db.close();
  console.log(markers.filter((marker, at) => at > 0 && marker > markers[at - 1]).length);
' "$root/hub/hub.db")
[ "$switched" = 1 ] || fail "the chain holds $switched switch entries, not 1"
[ "$(entries)" = $((held_entries + 1)) ] || fail "the chain grew from $held_entries to $(entries) entries, not by one switch entry"

[ "$(curl -fsS "$url/v1/version" | "$bun" -e 'const v = JSON.parse(await Bun.stdin.text()); process.stdout.write(`${v.min}..${v.max}`)')" = 2..2 ] ||
  fail 'the switched hub does not report 2..2'

as b plans add Skills from-b-after P2 S >/dev/null 2>&1 || fail 'store b could not write an event after the switch'
synced b
synced a
as a plans add Skills from-a-after P2 S >/dev/null 2>&1 || fail 'store a could not write an event after the switch'
synced a
synced b
holds 004 from-b-after
holds 005 from-a-after

authors=$("$bun" -e '
  import { Database } from "bun:sqlite";
  const [hub, history] = process.argv.slice(1);
  const before = new Set((await Bun.file(history).text()).split("\n").filter(Boolean));
  const db = new Database(hub, { readonly: true });
  const authors = new Set();
  for (const [id, author, envelope] of db.query("SELECT id, author, envelope FROM events").values()) {
    if (before.has(id)) continue;
    const marker = new Uint8Array(envelope)[0];
    if (marker !== 2) { console.log(`marker ${marker}`); process.exit(0); }
    authors.add(author);
  }
  db.close();
  console.log(authors.size);
' "$root/hub/hub.db" "$root/history.ids")
[ "$authors" = 2 ] || fail "events written after the switch are not marker 2 from both stores: $authors"

for name in a b; do
  HOME=$root/$name/home HUB_KEYS=file "$bun" -e '
    const [checkout, store, history] = process.argv.slice(1);
    const { envelopeEpoch, open } = await import(`${checkout}/packages/core/src/index.ts`);
    const { openStore } = await import(`${checkout}/packages/cli/src/plans/store.ts`);
    const { epochKeys, readLocal, verifiedLocal } = await import(`${checkout}/packages/cli/src/hub/vault.ts`);
    const { keyStore } = await import(`${checkout}/packages/cli/src/hub/keys.ts`);
    const opened = openStore(store);
    const local = readLocal(opened);
    const membership = await verifiedLocal(local);
    const own = await keyStore().read(local.device);
    const keys = await epochKeys(membership, local.device, own.wrap);
    const read = opened.db.query("SELECT envelope FROM events WHERE id = ? AND quarantined IS NULL");
    for (const id of (await Bun.file(history).text()).split("\n").filter(Boolean)) {
      const row = read.get(id);
      if (row === null) throw new Error(`no event ${id}`);
      const envelope = new Uint8Array(row.envelope);
      await open(keys.get(envelopeEpoch(envelope)), "events", envelope, id);
    }
    opened.db.close();
  ' "$checkout" "$root/$name/plans/plans.db" "$root/history.ids" >"$root/reopen.out" 2>&1 ||
    fail "store $name cannot open every history event with its keys after the switch: $(cat "$root/reopen.out")"
done

as b plans show Skills 001 2>&1 | grep -q 'written under generation 1' || fail 'store b cannot read the plan file store a wrote before the switch'
as b hub status >"$root/status.out" 2>&1 || fail "hub status failed: $(cat "$root/status.out")"
grep -qx 'generation 2' "$root/status.out" || fail "hub status prints no generation 2 line: $(cat "$root/status.out")"
[ "$(quarantined)" = 0 ] || fail 'a store quarantined events in the switch stage'
say "switch: one switch entry, the hub reports 2..2, both stores write marker 2 and read all $(wc -l <"$root/history.ids" | tr -d ' ') history events"

say 'leases: the plan store a pinned in the history stage is still its lease after the switch'

as b plans pin Skills 001 >"$root/pin-after.out" 2>&1 && fail 'store b pinned 001 after the switch while store a holds it'
cmp -s "$root/pin-held.out" "$root/pin-after.out" ||
  fail "store b's refusal changed across the switch: $(cat "$root/pin-held.out") then $(cat "$root/pin-after.out")"
leases >"$root/leases.after"
cmp -s "$root/leases.pinned" "$root/leases.after" ||
  fail "the hub's leases changed across the switch: $(cat "$root/leases.pinned") then $(tr '\n' ' ' <"$root/leases.after")"
as a plans pin Skills 001 --for 30d >"$root/pin.out" 2>&1 || fail "store a could not renew its pin of 001 after the switch: $(cat "$root/pin.out")"
leases >"$root/leases.renewed"
cut -d ' ' -f 1-3 "$root/leases.renewed" | cmp -s "$root/leases.before" - ||
  fail "store a's renewal left another lease than the one it took: $(tr '\n' ' ' <"$root/leases.renewed")"
[ "$(cut -d ' ' -f 4 "$root/leases.renewed")" -gt "$(cut -d ' ' -f 4 "$root/leases.pinned")" ] ||
  fail "store a's renewal did not move the lease's expiry: $(cat "$root/leases.pinned") then $(cat "$root/leases.renewed")"
say "leases: $(cat "$root/pin-after.out"), and store a renews its pin"

say 'passed'
