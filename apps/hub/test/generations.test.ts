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
  hubLog,
  hubPool,
  overlapped,
  push,
  send,
  spoken,
  wire,
  type Device,
  type Vault,
} from "./harness.ts";
import { STORE_VERSION } from "../src/store.ts";
import { toBase64 } from "../src/wire.ts";

const { hub: freshHub, vault } = hubPool();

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

  v.wire = 2;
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
  const stored = await send(
    v.hub,
    v.founder,
    "PUT",
    `/v1/blobs/${blob.id}`,
    {
      envelope: toBase64(blob.envelope),
    },
    spoken(v),
  );

  const membership = await send(
    v.hub,
    v.founder,
    "GET",
    "/v1/membership?after=1",
    undefined,
    spoken(v),
  );

  const events = await send(v.hub, v.founder, "GET", "/v1/events", undefined, spoken(v));
  const fetched = await send(v.hub, v.founder, "GET", `/v1/blobs/${blob.id}`, undefined, spoken(v));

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
  const events = await send(v.hub, v.founder, "GET", "/v1/events", undefined, spoken(v));

  expect(pushed.status).toBe(200);
  expect(events.json.events).toEqual([
    { hub_seq: 1, ...wire(before) },
    { hub_seq: 2, ...wire(after) },
  ]);
});

test("a blob is refused when its marker is not its epoch's generation", async () => {
  const v = await vault();
  const early = await blobUnder(2, currentKey(v));
  const refusedEarly = await send(
    v.hub,
    v.founder,
    "PUT",
    `/v1/blobs/${early.id}`,
    {
      envelope: toBase64(early.envelope),
    },
    spoken(v),
  );

  await switchVault(v);

  const late = await blobUnder(1, currentKey(v));
  const refusedLate = await send(
    v.hub,
    v.founder,
    "PUT",
    `/v1/blobs/${late.id}`,
    {
      envelope: toBase64(late.envelope),
    },
    spoken(v),
  );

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
  const stored = await send(
    v.hub,
    v.founder,
    "PUT",
    `/v1/blobs/${blob.id}`,
    {
      envelope: toBase64(withMarker(blob.envelope, 3)),
    },
    spoken(v),
  );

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
    await send(
      v.hub,
      v.founder,
      "PUT",
      `/v1/blobs/${put.id}`,
      {
        envelope: toBase64(put.envelope),
      },
      spoken(v),
    );

  await send(v.hub, v.founder, "DELETE", `/v1/blobs/${gone.id}`, { event: event.id }, spoken(v));

  const before = readRows(v.hub.dir);
  await v.hub.restart({ stopped: asStoreZero });
  const migrated = readRows(v.hub.dir);

  await switchVault(v);
  const later = await eventUnder(2, v.founder, currentKey(v));
  const pushed = await push(v, v.founder, [later]);
  const fresh = await blobUnder(2, currentKey(v));
  const stored = await send(
    v.hub,
    v.founder,
    "PUT",
    `/v1/blobs/${fresh.id}`,
    {
      envelope: toBase64(fresh.envelope),
    },
    spoken(v),
  );

  const fetched = await send(
    v.hub,
    v.founder,
    "GET",
    `/v1/blobs/${fresh.id}`,
    undefined,
    spoken(v),
  );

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

test("a switched vault makes the hub speak 2..2 and answer protocol 1 with the 426", async () => {
  const v = await vault();
  expect(await versionOf(v)).toEqual([1, 2]);

  await switchVault(v);
  const old = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, { wire: 1 });
  const current = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, spoken(v));

  expect(await versionOf(v)).toEqual([2, 2]);
  expect([old.status, old.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
  expect(current.status).toBe(200);
});

test("a hub held at protocol 1 whose vault switched ignores the hold and logs it", async () => {
  const v = await vault();
  await switchVault(v);
  await v.hub.restart({ protocolMax: "1" });

  const reply = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, spoken(v));

  expect(await versionOf(v)).toEqual([2, 2]);
  expect(reply.status).toBe(200);
  expect(hubLog(v.hub)).toContain("hold ignored, the vault is at generation 2\n");
});

test("an entry above the request's protocol is refused on the membership and vault routes", async () => {
  const v = await vault();
  const key = epochKey(currentKey(v).epoch + 1);
  const signer = { kind: "device" as const, id: v.founder.id, keys: v.founder.sign };
  const entry = await signEntry(2, signer, { kind: "epoch", key }, v.membership);

  const extended = await extend(v, entry);
  expect([extended.status, extended.json.reason, extended.json.entry]).toEqual([
    409,
    "entry-generation",
    1,
  ]);

  expect(count(v.hub, "membership")).toBe(1);
  expect(await versionOf(v)).toEqual([1, 2]);

  const fresh = await freshHub();
  const chain = { code: fresh.initCode, entries: [...v.entries, entry].map(toBase64) };
  const under1 = await send(fresh, undefined, "POST", "/v1/vault", chain);
  const under2 = await send(fresh, undefined, "POST", "/v1/vault", chain, { wire: 2 });

  expect([under1.status, under1.json.reason]).toEqual([409, "entry-generation"]);
  expect(under2.status).toBe(201);
});

test("a protocol 1 request in flight when the vault switches is answered with the 426", async () => {
  const v = await vault();
  const key = epochKey(currentKey(v).epoch + 1);
  const signer = { kind: "device" as const, id: v.founder.id, keys: v.founder.sign };
  const entry = await signEntry(2, signer, { kind: "epoch", key }, v.membership);

  const switching = async () => {
    v.wire = 2;
    const reply = await extend(v, entry);
    if (reply.status !== 200) throw new Error(`the switch failed: ${reply.text}`);
  };

  const reply = await overlapped([switching], () =>
    send(v.hub, v.founder, "GET", "/v1/membership?after=0", undefined, { wire: 1 }),
  );

  expect([reply.status, reply.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
});
