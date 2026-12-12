import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseId, randomId, type EpochKey } from "@renga/core";
import {
  authored,
  count,
  currentKey,
  hubPool,
  push,
  rotate,
  sealBlob,
  send,
  wire,
  writable,
} from "./harness.ts";
import { STORE_VERSION } from "../src/store.ts";
import { toBase64 } from "../src/wire.ts";

const { hub, vault } = hubPool();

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

function asStoreZero(dir: string, incarnation: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `hub.db${suffix}`), { force: true });

  const db = new Database(join(dir, "hub.db"), { create: true });
  try {
    db.exec(readFileSync(join(import.meta.dir, "store-0.sql"), "utf8"));
    db.run("INSERT INTO meta (key, value) VALUES ('incarnation', ?)", [incarnation]);
  } finally {
    db.close();
  }
}

async function blobOf(key: EpochKey) {
  const id = randomId();
  return { id, envelope: await sealBlob(key, id, "plan text") };
}

test("an entry, an event and a blob read back byte for byte", async () => {
  const v = await vault();
  await rotate(v);
  const event = await authored(v.founder, currentKey(v), { kind: "note" });
  const blob = await blobOf(currentKey(v));

  const pushed = await push(v, v.founder, [event]);
  const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${blob.id}`, {
    envelope: blob.envelope,
  });

  const membership = await send(v.hub, v.founder, "GET", "/v1/membership?after=1");
  const events = await send(v.hub, v.founder, "GET", "/v1/events");
  const fetched = await send(v.hub, v.founder, "GET", `/v1/blobs/${blob.id}`);

  expect([pushed.status, stored.status]).toEqual([200, 201]);
  expect(membership.json.entries).toEqual([toBase64(v.entries[1]!)]);
  expect(events.json.events).toEqual([{ hub_seq: 1, ...wire(event) }]);
  expect(fetched.json.envelope).toBe(blob.envelope);
});

test("a stored membership with a retired marker prevents startup", async () => {
  const v = await vault();
  await rotate(v);

  const restart = v.hub.restart({
    stopped: () =>
      writable(
        v.hub,
        "UPDATE membership SET entry = CAST(x'01' || substr(entry, 2) AS BLOB) WHERE position = 1",
      ),
  });

  await expect(restart).rejects.toMatchObject({ reason: "malformed", entry: 1 });
  expect(count(v.hub, "membership")).toBe(2);
});

test("refusing an unversioned vault leaves it readable by its original hub", async () => {
  const fixture = await hub();
  const original = fixture.incarnation;
  const restart = fixture.restart({
    stopped: (dir) => {
      asStoreZero(dir, original);
      writable(
        fixture,
        "INSERT INTO membership VALUES (0, zeroblob(32), CAST(x'01' || zeroblob(64) AS BLOB))",
      );
    },
  });

  await expect(restart).rejects.toMatchObject({ reason: "malformed", entry: 0 });
  expect(storeVersion(fixture.dir)).toBe(0);
  expect(readRows(fixture.dir).meta).toEqual([{ key: "incarnation", value: original }]);
});

test("an unversioned blob is refused before rebuilding the table", async () => {
  const fixture = await hub();
  const original = fixture.incarnation;
  const restart = fixture.restart({
    stopped: (dir) => {
      asStoreZero(dir, original);
      writable(
        fixture,
        "INSERT INTO blobs VALUES (lower(hex(randomblob(16))), 1, CAST(x'010001' || zeroblob(28) AS BLOB))",
      );
    },
  });

  await expect(restart).rejects.toMatchObject({ reason: "envelope-version" });
  expect(storeVersion(fixture.dir)).toBe(0);
  expect(count(fixture, "blobs")).toBe(1);
});

test.each(["events", "blobs"] as const)(
  "a retired marker in stored %s prevents startup",
  async (table) => {
    const v = await vault();
    const event = await authored(v.founder, currentKey(v), { kind: "note" });
    const blob = await blobOf(currentKey(v));
    await push(v, v.founder, [event]);
    await send(v.hub, v.founder, "PUT", `/v1/blobs/${blob.id}`, { envelope: blob.envelope });

    const restart = v.hub.restart({
      stopped: () =>
        writable(
          v.hub,
          `PRAGMA ignore_check_constraints = ON;
         UPDATE ${table} SET envelope = CAST(x'01' || substr(envelope, 2) AS BLOB);`,
        ),
    });

    await expect(restart).rejects.toMatchObject({ reason: "envelope-version" });
    expect(count(v.hub, table)).toBe(1);
  },
);

test("rebuilding a store preserves its rows and the next event sequence", async () => {
  const v = await vault();
  const event = await authored(v.founder, currentKey(v), { kind: "note" });
  const blob = await blobOf(currentKey(v));
  const gone = await blobOf(currentKey(v));
  await push(v, v.founder, [event]);

  for (const put of [blob, gone])
    await send(v.hub, v.founder, "PUT", `/v1/blobs/${put.id}`, {
      envelope: put.envelope,
    });

  await send(v.hub, v.founder, "DELETE", `/v1/blobs/${gone.id}`, { event: event.id });

  const before = readRows(v.hub.dir);
  await v.hub.restart({
    stopped: () =>
      writable(
        v.hub,
        "PRAGMA user_version = 0; UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'events'",
      ),
  });

  const migrated = readRows(v.hub.dir);

  await rotate(v);
  const later = await authored(v.founder, currentKey(v), { kind: "later" });
  const pushed = await push(v, v.founder, [later]);
  const fresh = await blobOf(currentKey(v));
  const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${fresh.id}`, {
    envelope: fresh.envelope,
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
  expect(fetched.json.envelope).toBe(fresh.envelope);
  expect(after.membership.slice(0, 1)).toEqual(before.membership);
  expect(after.blobs.filter((row) => row.id !== fresh.id)).toEqual(before.blobs);
  expect(after.tombstones).toEqual(before.tombstones);
  expect(after.events.map((row) => [row.hub_seq, row.id])).toEqual([
    [1, event.id],
    [7, later.id],
  ]);

  expect(after.events[0]).toEqual(before.events[0]);
});

test("a restored unversioned store moves its incarnation to previous", async () => {
  const fixture = await hub();
  const before = fixture.incarnation;
  await fixture.restart({ restored: true, stopped: (dir) => asStoreZero(dir, before) });

  const meta = readRows(fixture.dir).meta;

  expect(fixture.incarnation).not.toBe(before);
  expect(meta).toEqual([
    { key: "current", value: fixture.incarnation },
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
