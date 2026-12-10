import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationOf, leaseKey, subkey, type Entry } from "@renga/core";
import { appendLog } from "../plans/commit.ts";
import { storedEnvelopes } from "../plans/outbox.ts";
import { syncMeta } from "../plans/sync.ts";
import { startHubFixture, type HubFixture } from "../test/hub-fixture.ts";
import { cleanup, enroll, machine, runCleanup, sync, type Machine } from "../test/hub-machines.ts";
import type { Fetch } from "./client.ts";
import { enrolled, init, recover } from "./enroll.ts";
import { leaserOf } from "./leases.ts";
import { Offline } from "./network.ts";
import { LONG_BUDGET, statusVerb, syncOnce } from "./sync.ts";
import { readLocal, verifiedLocal } from "./vault.ts";

setDefaultTimeout(60_000);

afterEach(runCleanup);

async function heldHub(): Promise<HubFixture> {
  const fixture = await startHubFixture({ protocolMax: "1" });
  cleanup.push(() => fixture.stop());
  return fixture;
}

async function pair(
  fixture: HubFixture,
  fetcher?: Fetch,
): Promise<{ a: Machine; b: Machine; code: string }> {
  const a = await machine({ "Skills/001-one.md": "# 001 one\n" }, undefined, fetcher);
  await init(a.deps, fixture.url, fixture.initCode ?? "", "A");
  const line = a.lines.find((text) => text.startsWith("recovery code ")) ?? "";

  const b = await machine(undefined, undefined, fetcher);
  await enroll(a, b, fixture, "B");
  await sync(a, fixture.url);
  await sync(b, fixture.url);

  return { a, b, code: line.slice("recovery code ".length) };
}

async function protocolRange(fixture: HubFixture): Promise<{ min: number; max: number }> {
  const response = await fetch(`${fixture.url}/v1/version`);
  const { min, max } = (await response.json()) as { min: number; max: number };
  return { min, max };
}

async function epochNow(m: Machine): Promise<number> {
  const membership = await verifiedLocal(readLocal(m.store));
  if (membership === undefined) throw new Error("the store is not enrolled");
  return membership.checkpoint.epoch;
}

async function chainOf(m: Machine): Promise<readonly Entry[]> {
  const membership = await verifiedLocal(readLocal(m.store));
  if (membership === undefined) throw new Error("the store is not enrolled");
  return membership.entries;
}

function switches(entries: readonly Entry[]): number {
  return entries.filter(
    (entry, index) => index > 0 && entry.generation > (entries[index - 1]?.generation ?? 0),
  ).length;
}

async function generationNow(m: Machine): Promise<number> {
  const membership = await verifiedLocal(readLocal(m.store));
  if (membership === undefined) throw new Error("the store is not enrolled");
  return generationOf(membership);
}

function hubMarkers(fixture: HubFixture): { events: number[]; blobs: number[]; entries: number[] } {
  const db = new Database(join(fixture.dir, "hub.db"), { readonly: true });
  try {
    const markers = (query: string) =>
      db
        .query<{ bytes: Uint8Array }, []>(query)
        .all()
        .map((row) => new Uint8Array(row.bytes)[0] ?? 0);

    return {
      events: markers("SELECT envelope AS bytes FROM events"),
      blobs: markers("SELECT envelope AS bytes FROM blobs"),
      entries: markers("SELECT entry AS bytes FROM membership"),
    };
  } finally {
    db.close();
  }
}

function hubEvent(fixture: HubFixture, id: string): { epoch: number; marker: number } | undefined {
  const db = new Database(join(fixture.dir, "hub.db"), { readonly: true });
  try {
    const row = db
      .query<{ epoch: number; envelope: Uint8Array }, { id: string }>(
        "SELECT epoch, envelope FROM events WHERE id = $id",
      )
      .get({ id });

    return row === null
      ? undefined
      : { epoch: row.epoch, marker: new Uint8Array(row.envelope)[0] ?? 0 };
  } finally {
    db.close();
  }
}

function eventPushes(fixture: HubFixture, device: string): string[] {
  return readFileSync(join(fixture.dir, "hub.log"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("POST /v1/events ") && line.includes(` ${device} `))
    .map((line) => line.split(" ")[2] ?? "");
}

test("an event sealed before the switch is refused below the epoch, sealed again under generation 2 and accepted", async () => {
  const fixture = await heldHub();
  let dropping = false;
  const dropper: Fetch = async (url, init) => {
    if (dropping && init.method === "POST" && new URL(url).pathname === "/v1/events")
      throw new Error("connection reset");

    return fetch(url, init);
  };

  const { a, b } = await pair(fixture, dropper);
  const device = syncMeta(b.store).device ?? "";
  await appendLog("Skills", "001", "start", "feat/one", { PLANS_DIR: b.root });

  dropping = true;
  await expect(sync(b, fixture.url)).rejects.toBeInstanceOf(Offline);
  dropping = false;

  const [stale] = storedEnvelopes(b.store, device, syncMeta(b.store).pushed, 1);
  if (stale === undefined) throw new Error("B sealed no event");

  expect(new Uint8Array(stale.envelope)[0]).toBe(1);

  await fixture.restart({ protocolMax: "2" });
  expect(await sync(a, fixture.url)).toContain("vault now at generation 2");

  writeFileSync(join(fixture.dir, "hub.log"), "");
  await sync(b, fixture.url);

  expect(eventPushes(fixture, device)[0]).toBe("409");
  expect(hubEvent(fixture, stale.id)).toEqual({ epoch: 2, marker: 2 });
  expect(storedEnvelopes(b.store, device, syncMeta(b.store).pushed, 1)).toEqual([]);
});

test("two stores that sync at the same moment leave exactly one switch entry", async () => {
  const fixture = await heldHub();
  let arrived = 0;
  let racing = false;
  let release: () => void = () => {};
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });

  const barrier: Fetch = async (url, init) => {
    if (racing && init.method === "POST" && new URL(url).pathname === "/v1/membership") {
      arrived++;
      if (arrived === 2) release();
      await Promise.race([together, Bun.sleep(5_000)]);
    }

    return fetch(url, init);
  };

  const { a, b } = await pair(fixture, barrier);
  await fixture.restart({ protocolMax: "2" });

  racing = true;
  const [fromA, fromB] = await Promise.all([sync(a, fixture.url), sync(b, fixture.url)]);
  racing = false;

  const chain = await chainOf(a);
  expect(arrived).toBe(2);
  expect(switches(chain)).toBe(1);
  expect((await chainOf(b)).length).toBe(chain.length);
  expect([await generationNow(a), await generationNow(b)]).toEqual([2, 2]);
  expect([fromA, fromB].map((lines) => lines.includes("vault now at generation 2"))).toEqual([
    true,
    true,
  ]);
});

test("a hub under the hold never switches and every new artifact carries marker 1", async () => {
  const fixture = await heldHub();
  const { a, b } = await pair(fixture);

  await appendLog("Skills", "001", "start", "feat/one", { PLANS_DIR: a.root });
  await appendLog("Skills", "001", "handback", "feat/one", { PLANS_DIR: b.root });
  await sync(a, fixture.url);
  await sync(b, fixture.url);
  await sync(a, fixture.url);

  const markers = hubMarkers(fixture);
  const all = [...markers.events, ...markers.blobs, ...markers.entries];

  expect(switches(await chainOf(a))).toBe(0);
  expect([await generationNow(a), await generationNow(b)]).toEqual([1, 1]);

  expect(markers.events.length).toBeGreaterThan(0);
  expect(markers.blobs.length).toBeGreaterThan(0);
  expect(new Set(all)).toEqual(new Set([1]));
  expect(readFileSync(join(fixture.dir, "hub.log"), "utf8")).not.toContain(
    "POST /v1/membership 409",
  );
});

test("a quiet sync switches the vault and a later status announces it and names the generation", async () => {
  const fixture = await heldHub();
  const { a } = await pair(fixture);
  await fixture.restart({ protocolMax: "2" });

  a.lines.length = 0;
  const quiet = { ...a.deps, quiet: true };
  await syncOnce(quiet, fixture.url, {
    budget: LONG_BUDGET,
    publishQuarantine: false,
    quiet: true,
  });

  expect(a.lines).toEqual([]);
  expect(await generationNow(a)).toBe(2);

  await statusVerb(a.deps, fixture.url, "local");
  expect(a.lines).toContain("vault now at generation 2");
  expect(a.lines).toContain("generation 2");

  a.lines.length = 0;
  await statusVerb(a.deps, fixture.url, "local");
  expect(a.lines).not.toContain("vault now at generation 2");
  expect(a.lines).toContain("generation 2");
});

async function restoredBeforeSwitch(): Promise<{ fixture: HubFixture; a: Machine; b: Machine }> {
  const fixture = await heldHub();
  const { a, b } = await pair(fixture);
  const backup = mkdtempSync(join(tmpdir(), "hub-backup-"));
  cleanup.push(() => rmSync(backup, { recursive: true, force: true }));

  const files = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("hub.db"));
  await fixture.restart({
    protocolMax: "2",
    stopped: (dir) => {
      for (const name of files(dir)) cpSync(join(dir, name), join(backup, name));
    },
  });

  expect(await sync(a, fixture.url)).toContain("vault now at generation 2");

  await fixture.restart({
    protocolMax: "2",
    restored: true,
    stopped: (dir) => {
      for (const name of files(dir)) rmSync(join(dir, name));
      for (const name of files(backup)) cpSync(join(backup, name), join(dir, name));
    },
  });

  return { fixture, a, b };
}

test("a store that missed the switch waits out its reconcile, so a restored hub gets the switch back", async () => {
  const { fixture, a, b } = await restoredBeforeSwitch();

  const first = await sync(b, fixture.url);
  expect(first).toContain("reconciled");
  expect(first).not.toContain("vault now at generation 2");

  await sync(a, fixture.url);
  expect(await sync(b, fixture.url)).toContain("vault now at generation 2");

  expect(switches(await chainOf(b))).toBe(1);
  expect((await chainOf(b)).length).toBe((await chainOf(a)).length);
});

test("a store holding the switch detects the fork when a restored hub took another switch", async () => {
  const { fixture, a, b } = await restoredBeforeSwitch();

  await sync(b, fixture.url);
  expect(await sync(b, fixture.url)).toContain("vault now at generation 2");
  await expect(sync(a, fixture.url)).rejects.toThrow("fork detected");
});

test("hub init against a hub offering protocol 2 founds the vault at generation 2", async () => {
  const fixture = await startHubFixture();
  cleanup.push(() => fixture.stop());

  const a = await machine({ "Skills/001-one.md": "# 001 one\n" });
  await init(a.deps, fixture.url, fixture.initCode ?? "", "A");
  expect(await protocolRange(fixture)).toEqual({ min: 2, max: 2 });

  const b = await machine();
  await enroll(a, b, fixture, "B");

  await appendLog("Skills", "001", "start", "feat/one", { PLANS_DIR: a.root });
  await appendLog("Skills", "001", "handback", "feat/one", { PLANS_DIR: b.root });
  await sync(a, fixture.url);
  await sync(b, fixture.url);
  await sync(a, fixture.url);

  const authors = [syncMeta(a.store).device ?? "", syncMeta(b.store).device ?? ""];
  const markers = hubMarkers(fixture);
  const all = [...markers.events, ...markers.blobs, ...markers.entries];

  expect((await chainOf(a))[0]?.generation).toBe(2);
  expect(authors.map((author) => eventPushes(fixture, author).length > 0)).toEqual([true, true]);
  expect(markers.events.length).toBeGreaterThan(0);
  expect(markers.blobs.length).toBeGreaterThan(0);
  expect(new Set(all)).toEqual(new Set([2]));
});

test("a vault founded at generation 2 is recovered from its printed code on a third store", async () => {
  const fixture = await startHubFixture();
  cleanup.push(() => fixture.stop());

  const { a, code } = await pair(fixture);
  await appendLog("Skills", "001", "start", "feat/one", { PLANS_DIR: a.root });
  await sync(a, fixture.url);

  const c = await machine();
  await recover(c.deps, fixture.url, code, "C");
  const device = readLocal(c.store).device ?? "";
  expect(c.lines.at(-1)).toBe(`device C ${device} enrolled`);

  await sync(c, fixture.url);
  const chain = await chainOf(c);
  expect(chain[0]?.generation).toBe(2);
  expect(switches(chain)).toBe(0);
  expect(chain.length).toBe((await chainOf(a)).length + 1);
});

test("a vault founded at generation 2 never switches, and one founded under the hold starts at marker 1", async () => {
  const fixture = await startHubFixture();
  cleanup.push(() => fixture.stop());

  const { a, b } = await pair(fixture);
  await sync(a, fixture.url);
  await sync(b, fixture.url);

  expect([(await chainOf(a)).length, (await chainOf(b)).length]).toEqual([2, 2]);
  expect([await epochNow(a), await epochNow(b)]).toEqual([1, 1]);
  expect([await generationNow(a), await generationNow(b)]).toEqual([2, 2]);

  const held = await heldHub();
  const founder = await machine();
  await init(founder.deps, held.url, held.initCode ?? "", "A");

  expect(hubMarkers(held).entries).toEqual([1]);
  expect(await protocolRange(held)).toEqual({ min: 1, max: 1 });
});

test("a vault founded at generation 2 derives its lease keys under generation 2", async () => {
  const fixture = await startHubFixture();
  cleanup.push(() => fixture.stop());

  const { b } = await pair(fixture);
  const current = await enrolled(b.deps, fixture.url);
  const leaser = await leaserOf(current, (method, path, body) =>
    current.client.call(method, path, body, current.signer),
  );

  const founding = current.epochKeys.get(1);
  if (leaser === undefined || founding === undefined) throw new Error("B holds no founding key");

  expect(await leaseKey(leaser.leases, "Skills", "001")).toBe(
    await leaseKey(await subkey(2, founding, "leases"), "Skills", "001"),
  );
});

test("a vault founded under the hold is recovered from its original code after the switch", async () => {
  const fixture = await heldHub();
  const { a, code } = await pair(fixture);
  await fixture.restart({ protocolMax: "2" });
  expect(await sync(a, fixture.url)).toContain("vault now at generation 2");

  const c = await machine();
  await recover(c.deps, fixture.url, code, "C");
  const device = readLocal(c.store).device ?? "";
  expect(c.lines.at(-1)).toBe(`device C ${device} enrolled`);

  const chain = await chainOf(c);
  expect(chain[0]?.generation).toBe(1);
  expect(switches(chain)).toBe(1);
  expect(await generationNow(c)).toBe(2);
});
