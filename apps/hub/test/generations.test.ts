import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  epochKey,
  parseId,
  randomId,
  seal,
  signEntry,
  signEvent,
  subkey,
  type Bytes,
  type EpochKey,
  type Generation,
} from "@renga/core";
import {
  authored,
  count,
  currentKey,
  extend,
  hubPool,
  push,
  send,
  wire,
  type Device,
  type Vault,
} from "./harness.ts";
import { STORE_VERSION } from "../src/store.ts";
import { toBase64 } from "../src/wire.ts";

const { vault } = hubPool();

const KEPT = ["meta", "membership", "events", "blobs", "tombstones"] as const;

type Rows = Record<(typeof KEPT)[number], Record<string, unknown>[]>;

function readRows(dir: string): Rows {
  const db = new Database(join(dir, "hub.db"), { readonly: true });
  try {
    const read = (table: string) =>
      db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY 1`).all();

    return {
      meta: read("meta"),
      membership: read("membership"),
      events: read("events"),
      blobs: read("blobs"),
      tombstones: read("tombstones"),
    };
  } finally {
    db.close();
  }
}

function storeVersion(dir: string): number {
  const db = new Database(join(dir, "hub.db"), { readonly: true });
  try {
    return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? -1;
  } finally {
    db.close();
  }
}

function asStoreZero(dir: string): void {
  const rows = readRows(dir);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `hub.db${suffix}`), { force: true });

  const db = new Database(join(dir, "hub.db"), { create: true });
  try {
    db.exec(readFileSync(join(import.meta.dir, "store-0.sql"), "utf8"));

    const meta = rows.meta.flatMap((row): Record<string, unknown>[] =>
      row.key === "current" ? [{ ...row, key: "incarnation" }] : [],
    );

    for (const table of KEPT)
      for (const row of table === "meta" ? meta : rows[table]) {
        const columns = Object.keys(row);
        const values = columns.map((column) => row[column] as string | number | Uint8Array);
        db.query(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ).run(...values);
      }

    db.run("UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'events'");
  } finally {
    db.close();
  }
}

const PLAIN = new TextEncoder().encode("plan text");

async function switchVault(v: Vault): Promise<Bytes> {
  const key = epochKey(currentKey(v).epoch + 1);
  const entry = await signEntry(
    2,
    { kind: "device", id: v.founder.id, keys: v.founder.sign },
    { kind: "epoch", key },
    v.membership,
  );

  const reply = await extend(v, entry);
  if (reply.status !== 200) throw new Error(`the switch failed: ${reply.text}`);

  v.keys.push(key);
  return entry;
}

async function eventUnder(generation: Generation, author: Device, key: EpochKey) {
  const id = Bun.randomUUIDv7("hex");
  const envelope = await seal(await subkey(generation, key, "events"), PLAIN, id);
  const signed = await signEvent(
    generation,
    { id: author.id, keys: author.sign },
    id,
    envelope,
    author.tail,
  );

  author.tail = signed.tail;
  return signed.event;
}

async function blobUnder(generation: Generation, key: EpochKey, id = randomId()) {
  return { id, envelope: await seal(await subkey(generation, key, "blobs"), PLAIN, id) };
}

function withMarker(envelope: Bytes, marker: number): Bytes {
  const changed = new Uint8Array(envelope);
  changed[0] = marker;
  return changed;
}

test("an entry, an event and a blob under generation 2 read back byte for byte", async () => {
  const v = await vault();
  const entry = await switchVault(v);
  const event = await eventUnder(2, v.founder, currentKey(v));
  const blob = await blobUnder(2, currentKey(v));

  const pushed = await push(v, v.founder, [event]);
  const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${blob.id}`, {
    envelope: toBase64(blob.envelope),
  });

  const membership = await send(v.hub, v.founder, "GET", "/v1/membership?after=1", undefined);

  const events = await send(v.hub, v.founder, "GET", "/v1/events", undefined);
  const fetched = await send(v.hub, v.founder, "GET", `/v1/blobs/${blob.id}`, undefined);

  expect([pushed.status, stored.status]).toEqual([200, 201]);
  expect(membership.json.entries).toEqual([toBase64(entry)]);
  expect(events.json.events).toEqual([{ hub_seq: 1, ...wire(event) }]);
  expect(fetched.json.envelope).toBe(toBase64(blob.envelope));
});

test("generation 1 history still pushes after the switch", async () => {
  const v = await vault();
  const before = await authored(v.founder, currentKey(v), { kind: "note" });
  await switchVault(v);

  const after = await eventUnder(2, v.founder, currentKey(v));
  const pushed = await push(v, v.founder, [before, after], true);
  const events = await send(v.hub, v.founder, "GET", "/v1/events", undefined);

  expect(pushed.status).toBe(200);
  expect(events.json.events).toEqual([
    { hub_seq: 1, ...wire(before) },
    { hub_seq: 2, ...wire(after) },
  ]);
});

test("a blob is refused when its marker is not its epoch's generation", async () => {
  const v = await vault();
  const early = await blobUnder(2, currentKey(v));
  const refusedEarly = await send(v.hub, v.founder, "PUT", `/v1/blobs/${early.id}`, {
    envelope: toBase64(early.envelope),
  });

  await switchVault(v);

  const late = await blobUnder(1, currentKey(v));
  const refusedLate = await send(v.hub, v.founder, "PUT", `/v1/blobs/${late.id}`, {
    envelope: toBase64(late.envelope),
  });

  expect([refusedEarly.status, refusedEarly.json.reason, refusedEarly.json.epoch]).toEqual([
    409,
    "envelope-generation",
    1,
  ]);

  expect([refusedLate.status, refusedLate.json.reason, refusedLate.json.epoch]).toEqual([
    409,
    "envelope-generation",
    2,
  ]);

  expect(count(v.hub, "blobs")).toBe(0);
});

test("marker 3 is refused as envelope-version and stores no row", async () => {
  const v = await vault();
  const event = await eventUnder(1, v.founder, currentKey(v));
  const blob = await blobUnder(1, currentKey(v));
  const entry = await signEntry(
    1,
    { kind: "device", id: v.founder.id, keys: v.founder.sign },
    { kind: "epoch", key: epochKey(2) },
    v.membership,
  );

  const pushed = await push(v, v.founder, [{ ...event, envelope: withMarker(event.envelope, 3) }]);
  const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${blob.id}`, {
    envelope: toBase64(withMarker(blob.envelope, 3)),
  });

  const extended = await extend(v, withMarker(entry, 3));

  expect([pushed.status, pushed.json.reason]).toEqual([400, "envelope-version"]);
  expect([stored.status, stored.json.reason]).toEqual([400, "envelope-version"]);
  expect([extended.status, extended.json.reason]).toEqual([400, "malformed"]);
  expect([count(v.hub, "events"), count(v.hub, "blobs"), count(v.hub, "membership")]).toEqual([
    0, 0, 1,
  ]);
});

test("a store from main keeps its generation 1 rows and takes generation 2 beside them", async () => {
  const v = await vault();
  const event = await authored(v.founder, currentKey(v), { kind: "note" });
  const blob = await blobUnder(1, currentKey(v));
  const gone = await blobUnder(1, currentKey(v));
  await push(v, v.founder, [event]);

  for (const put of [blob, gone])
    await send(v.hub, v.founder, "PUT", `/v1/blobs/${put.id}`, {
      envelope: toBase64(put.envelope),
    });

  await send(v.hub, v.founder, "DELETE", `/v1/blobs/${gone.id}`, { event: event.id });

  const before = readRows(v.hub.dir);
  await v.hub.restart({ stopped: asStoreZero });
  const migrated = readRows(v.hub.dir);

  await switchVault(v);
  const later = await eventUnder(2, v.founder, currentKey(v));
  const pushed = await push(v, v.founder, [later]);
  const fresh = await blobUnder(2, currentKey(v));
  const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${fresh.id}`, {
    envelope: toBase64(fresh.envelope),
  });

  const fetched = await send(v.hub, v.founder, "GET", `/v1/blobs/${fresh.id}`, undefined);

  const after = readRows(v.hub.dir);

  const kept = KEPT.map((table) => before[table].length);
  expect(kept).toEqual([2, 1, 1, 1, 1]);
  expect(migrated).toEqual(before);

  expect(migrated.meta).toContainEqual({ key: "incarnation", value: "retired" });
  expect(() => parseId("retired")).toThrow();
  expect(storeVersion(v.hub.dir)).toBe(STORE_VERSION);

  expect([pushed.status, stored.status]).toEqual([200, 201]);
  expect(fetched.json.envelope).toBe(toBase64(fresh.envelope));
  expect(after.membership.slice(0, 1)).toEqual(before.membership);
  expect(after.blobs.filter((row) => row.id !== fresh.id)).toEqual(before.blobs);
  expect(after.tombstones).toEqual(before.tombstones);
  expect(after.events.map((row) => [row.hub_seq, row.id])).toEqual([
    [1, event.id],
    [7, later.id],
  ]);

  expect(after.events[0]).toEqual(before.events[0]);
});

test("a restored store from main moves its incarnation to previous", async () => {
  const v = await vault();
  const before = v.hub.incarnation;
  await v.hub.restart({ restored: true, stopped: asStoreZero });

  const meta = readRows(v.hub.dir).meta;

  expect(v.hub.incarnation).not.toBe(before);
  expect(meta).toEqual([
    { key: "current", value: v.hub.incarnation },
    { key: "incarnation", value: "retired" },
    { key: "previous", value: before },
  ]);
});

test("a store from a later version is refused at start", async () => {
  const v = await vault();
  const later = STORE_VERSION + 1;

  const restarted = v.hub.restart({
    stopped: (dir) => {
      const db = new Database(join(dir, "hub.db"));
      db.exec(`PRAGMA user_version = ${later}`);
      db.close();
    },
  });

  await expect(restarted).rejects.toThrow(
    `hub.db is store version ${later}, this hub reads up to ${STORE_VERSION}`,
  );

  expect(storeVersion(v.hub.dir)).toBe(later);
});

async function versionOf(v: Vault): Promise<[unknown, unknown]> {
  const body = (await (await fetch(`${v.hub.url}/v1/version`)).json()) as Record<string, unknown>;
  return [body.min, body.max];
}

test("a hub speaks 2..2 before and after the switch and answers protocol 1 with the 426", async () => {
  const v = await vault();
  const before = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, { wire: 1 });
  expect(await versionOf(v)).toEqual([2, 2]);

  await switchVault(v);
  const after = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, { wire: 1 });
  const current = await send(v.hub, v.founder, "GET", "/v1/leases");

  expect(await versionOf(v)).toEqual([2, 2]);
  expect([before.status, before.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
  expect([after.status, after.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
  expect(current.status).toBe(200);
});
