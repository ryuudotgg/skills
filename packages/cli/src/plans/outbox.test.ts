import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COLUMNS, ISSUE_FILED, issuePlan, LOG_HEADER } from "@renga/core";
import { importStore } from "./import.ts";
import {
  finishSync,
  held,
  hold,
  markDrained,
  missedFetches,
  publishQuarantine,
  quarantinedCount,
  queuedFetches,
  release,
  unsealed,
  waiting,
} from "./outbox.ts";

import { appendEvent, insertRevision, openStore, type Store } from "./store.ts";
import { setSyncMeta } from "./sync.ts";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function plans(): Promise<{ root: string; store: Store }> {
  const root = mkdtempSync(join(tmpdir(), "plans-outbox-"));
  mkdirSync(join(root, "Skills"), { recursive: true });
  writeFileSync(join(root, "Skills", "index.tsv"), `${COLUMNS.join("\t")}\n`);
  writeFileSync(join(root, "log.tsv"), LOG_HEADER);
  await importStore({ PLANS_DIR: root });

  const store = openStore(join(root, "plans.db"));
  cleanup.push(() => {
    try {
      store.db.close();
    } catch {}

    rmSync(root, { recursive: true, force: true });
  });

  return { root, store };
}

const FILED_AT = Date.UTC(2026, 10, 1);
function file(store: Store, n: number): string {
  return appendEvent(store, {
    kind: "stored",
    at: FILED_AT + n * 1000,
    project: "Skills",
    plan: issuePlan(n),
    type: ISSUE_FILED,
    payload: { n, title: `issue ${n}`, body: null, from: null },
  });
}

function revoke(store: Store, author: string, ids: readonly string[]): void {
  for (const [index, id] of ids.entries())
    store.db.run(
      "UPDATE events SET author = ?, sequence = ?, quarantined = 'revoked' WHERE id = ?",
      [author, index + 1, id],
    );
}

function seqOf(store: Store, id: string): number {
  return (store.db.query("SELECT seq FROM events WHERE id = ?").get(id) as { seq: number }).seq;
}

type TwoDevices = {
  root: string;
  store: Store;
  revoked: string[];
  below: string;
  above: string;
};

async function heldUnderTwoDevices(): Promise<TwoDevices> {
  const { root, store } = await plans();

  const first = [file(store, 1), file(store, 2)];
  revoke(store, A, first);
  hold(store, A);

  const second = [file(store, 3)];
  revoke(store, B, second);
  const below = file(store, 4);
  hold(store, B);

  const above = file(store, 5);
  return { root, store, revoked: [...first, ...second], below, above };
}

test("a store held under two devices counts and republishes both", async () => {
  const { root, store, revoked } = await heldUnderTwoDevices();
  expect(quarantinedCount(store, C)).toBe(4);

  expect(await publishQuarantine(root, store, C)).toBe(4);
  expect(held(store)).toBeUndefined();

  for (const id of revoked) {
    const { project, plan, type } = store.db
      .query("SELECT project, plan, type FROM events WHERE id = ?")
      .get(id) as { project: string; plan: string; type: string };

    const copies = store.db
      .query(
        `SELECT id FROM events WHERE project = ? AND plan = ? AND type = ?
           AND author IS NULL AND quarantined IS NULL`,
      )
      .all(project, plan, type);

    expect(copies).toHaveLength(1);
  }
});

test("a marked device that is current holds its whole outbox", async () => {
  const { store, below, above } = await heldUnderTwoDevices();
  const through = seqOf(store, below);

  expect(unsealed(store, B, 100)).toEqual([]);
  expect(unsealed(store, C, 100).map((event) => event.record.id)).toEqual([above]);

  release(store, B);
  expect(held(store)).toEqual({ devices: [A], through });
});

test("a fetch falls back to another copy when one is not on the hub", async () => {
  const { store } = await plans();
  const digest = "d".repeat(64);
  const [first, second] = [file(store, 1), file(store, 2)];
  for (const [event, locator] of [
    [first, A],
    [second, B],
  ] as const)
    insertRevision(store, {
      event,
      project: "Skills",
      path: "Skills/001-one.md",
      sha256: digest,
      captured: "2026-11-01T00:00:00Z",
      machine: store.machine,
      size: 1,
      locator,
    });

  store.db.run(
    "INSERT INTO blob_fetches (sha256, locator, event, queued, attempts) VALUES (?, ?, ?, 1, 1)",
    [digest, A, first],
  );

  expect(missedFetches(store).map((fetch) => fetch.locator)).toEqual([A, B]);
  expect(queuedFetches(store, 10, [A])).toEqual([{ sha256: digest, locator: B, event: second }]);
  expect(queuedFetches(store, 10, [B])).toEqual([{ sha256: digest, locator: A, event: first }]);
  expect(queuedFetches(store, 10, [A, B])).toEqual([]);
});

test("an old event has waited only since the outbox last emptied", async () => {
  const { store } = await plans();
  file(store, 1);
  expect(waiting(store)).toBeUndefined();

  setSyncMeta(store, { device: C });
  expect(waiting(store)).toEqual({ count: 1, since: "2026-11-01T00:00:01Z" });

  finishSync(store, "2026-11-20T00:00:00.000Z", false);
  expect(waiting(store)).toEqual({ count: 1, since: "2026-11-20T00:00:00.000Z" });

  markDrained(store, "2026-12-01T00:00:00.000Z");
  expect(waiting(store)).toEqual({ count: 1, since: "2026-12-01T00:00:00.000Z" });

  file(store, 60 * 60 * 24 * 40);
  expect(waiting(store)).toEqual({ count: 2, since: "2026-12-01T00:00:00.000Z" });
});
