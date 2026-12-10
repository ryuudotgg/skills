import { afterEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEASE_CONFLICT,
  epochKey,
  leaseKey,
  leasePlan,
  randomId,
  recoveryKeys,
  recoverySecret,
  rootFingerprint,
  signEntry,
  signingKeys,
  subkey,
  verifyChain,
  wrappingKeys,
  type Generation,
} from "@renga/core";
import { updateIndex } from "../plans/commit.ts";
import {
  leasesIn,
  recordConflict,
  recordHeld,
  recordReleased,
  releaseOwn,
} from "../plans/leases.ts";
import { leaseEvents, write } from "../plans/store.ts";
import { envOf, holderOf } from "../test/hub-checkout.ts";
import { startHubFixture } from "../test/hub-fixture.ts";
import {
  cleanup,
  runCleanup,
  enroll,
  enrolledPair,
  hub,
  machine,
  sync,
  syncedPair,
  type Machine,
} from "../test/hub-machines.ts";
import {
  DOING_TTL,
  heldLine,
  heldOf,
  hubLeases,
  iso,
  keyFor,
  leaserOf,
  openLeaser,
  removeLease,
  standingConflicts,
  syncLeases,
  take,
  type Call,
  type Leaser,
} from "./leases.ts";
import type { Fetch } from "./client.ts";
import { breakLease, leaseSession, pinPlans } from "./plan-leases.ts";
import { LONG_BUDGET, syncOnce } from "./sync.ts";

setDefaultTimeout(60_000);

// setSystemTime freezes Date.now, but each request's abort timer runs on real time. A budget no
// real request overruns leaves the faked clock as the only thing that spends it.
const BUDGET = 30_000;
const PAST_BUDGET = BUDGET + 100;

const HOUR = 60 * 60 * 1000;

afterEach(runCleanup);

afterEach(() => {
  setSystemTime();
});

async function setStatus(m: Machine, id: string, status: string): Promise<void> {
  await updateIndex(join(m.root, "Skills", "index.tsv"), (rows) => {
    for (const row of rows) if (row.id === id) row.status = status;
  });
}

type Seen = { method: string; path: string };

function onHubRequest(hook: (seen: Seen, answer: () => Promise<Response>) => Promise<Response>) {
  const real = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const seen = { method: init?.method ?? "GET", path: new URL(String(input)).pathname };
    return hook(seen, () => real(input, init));
  }) as typeof fetch);

  cleanup.push(() => spy.mockRestore());
}

async function takeAndRecord(m: Machine, leaser: Leaser, id: string): Promise<void> {
  const taken = await take(leaser, await keyFor(leaser, "Skills", id), {
    ttl: DOING_TTL,
    pinned: false,
  });

  if (taken.kind !== "taken") throw new Error(`${id} is held by ${taken.holder}`);

  const held = heldOf(taken.lease, await leaser.label(leaser.device));
  write(m.store, () => recordHeld(m.store, Date.now(), "Skills", id, held));
}

test("a refused provisional claim conflicts until the holder releases, then is offered afresh", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);

  const leaserA = await openLeaser(a.deps, fixture.url);
  const leaserB = await openLeaser(b.deps, fixture.url);
  const now = Date.now();
  write(b.store, () =>
    recordHeld(b.store, now, "Skills", "002", {
      device: leaserB.device,
      label: "B",
      acquired: iso(now),
      expires: iso(now + DOING_TTL),
      pinned: false,
      provisional: true,
      operation: randomId(),
    }),
  );

  await setStatus(b, "002", "DOING");
  await takeAndRecord(a, leaserA, "002");
  await setStatus(a, "002", "DOING");
  await sync(a, fixture.url);

  const lines = await sync(b, fixture.url);
  expect(lines).toContain(
    "conflict Skills 002 lease held by A, run renga plans lease break Skills 002",
  );

  expect(lines.at(-1)).toEndWith("conflicts 1");

  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["002"]));
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "002")).toBeUndefined();

  expect((await sync(b, fixture.url)).at(-1)).toEndWith("conflicts 0");
  expect(await holderOf(b, fixture.url, "002")).toBe(leaserB.device);

  const claim = leasesIn(b.store, "Skills")
    .get(leasePlan("Skills", "002"))
    ?.claims.get(leaserB.device);

  expect(claim && [claim.provisional, claim.conflict]).toEqual([false, null]);
});

test("a lease conflict a quiet sync recorded is printed by every loud sync until the holder releases", async () => {
  const fixture = await hub();
  let refuseLeases = false;
  const fetcher: Fetch = async (url, init) => {
    if (refuseLeases && new URL(url).pathname === "/v1/leases")
      return Response.json({ reason: "busy", message: "leases are busy" }, { status: 503 });

    return fetch(url, init);
  };

  const { a, b } = await syncedPair(fixture, fetcher);

  const leaserA = await openLeaser(a.deps, fixture.url);
  const leaserB = await openLeaser(b.deps, fixture.url);
  const now = Date.now();
  write(b.store, () =>
    recordHeld(b.store, now, "Skills", "002", {
      device: leaserB.device,
      label: "B",
      acquired: iso(now),
      expires: iso(now + DOING_TTL),
      pinned: false,
      provisional: true,
      operation: randomId(),
    }),
  );

  await setStatus(b, "002", "DOING");
  await takeAndRecord(a, leaserA, "002");
  await setStatus(a, "002", "DOING");
  await sync(a, fixture.url);

  const conflictEvents = () =>
    leaseEvents(b.store, { project: "Skills", plan: "002" }).filter(
      (event) => event.type === LEASE_CONFLICT,
    ).length;

  b.lines.length = 0;
  await syncOnce(b.deps, fixture.url, {
    budget: LONG_BUDGET,
    publishQuarantine: false,
    quiet: true,
  });

  expect(b.lines).toEqual([]);
  expect(conflictEvents()).toBe(1);

  for (const refused of [false, true]) {
    refuseLeases = refused;
    const lines = await sync(b, fixture.url);
    refuseLeases = false;
    expect(lines).toContain(
      "conflict Skills 002 lease held by A, run renga plans lease break Skills 002",
    );

    expect(lines.at(-1)).toEndWith("conflicts 1");
    expect(conflictEvents()).toBe(1);
  }

  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["002"]));
  await sync(a, fixture.url);

  const lines = await sync(b, fixture.url);
  expect(lines.filter((line) => line.startsWith("conflict "))).toEqual([]);
  expect(lines.at(-1)).toEndWith("conflicts 0");
  expect(conflictEvents()).toBe(1);
});

test("a lapsed DOING lease is taken again, and a lease whose row left DOING is released", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const leaser = await openLeaser(a.deps, fixture.url);

  await takeAndRecord(a, leaser, "001");
  await setStatus(a, "001", "DOING");

  const lapsed = (await hubLeases(leaser.call)).get(await keyFor(leaser, "Skills", "001"));
  if (lapsed === undefined) throw new Error("no lease taken");

  await removeLease(leaser.call, lapsed, "release");
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "001")).toBe(leaser.device);

  await setStatus(a, "001", "TODO");
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "001")).toBeUndefined();
  expect(leasesIn(a.store, "Skills").get(leasePlan("Skills", "001"))?.claims.size).toBe(0);
});

test("a pin taken after its lease lapsed is the one a DROPPED row releases", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const env = envOf(a, fixture);

  expect((await pinPlans("Skills", ["002"], "3d", env)).map((line) => line.ok)).toEqual([true]);

  const leaser = await openLeaser(a.deps, fixture.url);
  const lapsed = (await hubLeases(leaser.call)).get(await keyFor(leaser, "Skills", "002"));
  if (lapsed === undefined) throw new Error("no pin taken");

  await removeLease(leaser.call, lapsed, "release");
  await Bun.sleep(5);
  expect((await pinPlans("Skills", ["002"], "3d", env)).map((line) => line.ok)).toEqual([true]);

  await setStatus(a, "002", "DROPPED");
  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["002"]));
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "002")).toBeUndefined();
});

test("a pin or lease break names a fork, and says hub offline only when the hub is not reached", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);
  const env = envOf(a, fixture);

  const backup = mkdtempSync(join(tmpdir(), "hub-backup-"));
  cleanup.push(() => rmSync(backup, { recursive: true, force: true }));
  await fixture.restart({ stopped: (dir) => cpSync(dir, backup, { recursive: true }) });

  await enroll(a, await machine(), fixture, "C");

  await fixture.restart({
    stopped: (dir) => {
      rmSync(dir, { recursive: true, force: true });
      cpSync(backup, dir, { recursive: true });
    },
  });

  await enroll(b, await machine(), fixture, "D");
  await enroll(b, await machine(), fixture, "E");

  expect(await pinPlans("Skills", ["002"], "1d", env)).toEqual([
    { id: "002", line: "pin 002 refused: fork detected", ok: false },
  ]);

  expect(await breakLease("Skills", "001", env)).toEqual({ ok: false, reason: "fork detected" });

  await fixture.stop();

  expect(await pinPlans("Skills", ["002"], "1d", env)).toEqual([
    { id: "002", line: "pin 002 refused: hub offline", ok: false },
  ]);

  expect(await breakLease("Skills", "001", env)).toEqual({ ok: false, reason: "hub offline" });
});

test("a break ends a hub lease whose event this machine has not pulled, and it stays ended", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);

  const leaserB = await openLeaser(b.deps, fixture.url);
  await takeAndRecord(b, leaserB, "001");
  await setStatus(b, "001", "DOING");

  expect(await breakLease("Skills", "001", envOf(a, fixture))).toEqual({
    ok: true,
    line: "broke lease of B",
  });

  expect(await holderOf(b, fixture.url, "001")).toBeUndefined();

  await sync(a, fixture.url);
  await sync(b, fixture.url);
  expect(await holderOf(b, fixture.url, "001")).toBeUndefined();
  expect(leasesIn(b.store, "Skills").get(leasePlan("Skills", "001"))?.claims.size).toBe(0);
});

test("a restart after a handback the hub never heard of takes a new lease that sync keeps", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const leaser = await openLeaser(a.deps, fixture.url);

  await takeAndRecord(a, leaser, "001");
  await setStatus(a, "001", "DOING");
  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["001"]));
  await Bun.sleep(5);

  const session = await leaseSession(envOf(a, fixture));
  const started = await session.start("Skills", "001");
  session.close();
  if (started.kind !== "taken") throw new Error(`start took ${started.kind}`);

  write(a.store, () => recordHeld(a.store, Date.now(), "Skills", "001", started.held));
  await sync(a, fixture.url);

  expect(await holderOf(a, fixture.url, "001")).toBe(leaser.device);
  expect(
    leasesIn(a.store, "Skills").get(leasePlan("Skills", "001"))?.claims.get(leaser.device)
      ?.acquired,
  ).toBe(started.held.acquired);
});

test("a lease step derives no key for released history the hub cannot still hold", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const leaser = await openLeaser(a.deps, fixture.url);

  const ids = Array.from({ length: 20 }, (_, index) => String(101 + index));
  const started = Date.now() - 60_000;
  write(a.store, () => {
    for (const [index, id] of ids.entries())
      recordHeld(a.store, started + index, "Skills", id, {
        device: leaser.device,
        label: "A",
        acquired: iso(started + index),
        expires: iso(started + index + DOING_TTL),
        pinned: false,
        provisional: false,
        operation: null,
      });

    releaseOwn(a.store, started + ids.length, "Skills", ids);
  });

  await takeAndRecord(a, leaser, "001");
  await setStatus(a, "001", "DOING");

  const sign = spyOn(crypto.subtle, "sign");
  cleanup.push(() => sign.mockRestore());
  const derived = () =>
    sign.mock.calls.filter(
      ([algorithm]) => (typeof algorithm === "string" ? algorithm : algorithm.name) === "HMAC",
    ).length;

  sign.mockClear();
  await syncLeases(a.store, leaser);
  expect(derived()).toBe(1);
  expect(standingConflicts(a.store, leaser.device)).toEqual([]);
  expect(await holderOf(a, fixture.url, "001")).toBe(leaser.device);

  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["001"]));
  const held = (await hubLeases(leaser.call)).get(await keyFor(leaser, "Skills", "001"));
  if (held === undefined) throw new Error("no lease held");

  await removeLease(leaser.call, held, "release");
  sign.mockClear();
  await syncLeases(a.store, leaser);
  expect(derived()).toBe(0);
});

test("sync adopts a replacement lease whose local record was lost, so a handback releases it", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const leaser = await openLeaser(a.deps, fixture.url);

  await takeAndRecord(a, leaser, "001");
  await setStatus(a, "001", "DOING");

  const key = await keyFor(leaser, "Skills", "001");
  const first = (await hubLeases(leaser.call)).get(key);
  if (first === undefined) throw new Error("no lease taken");

  await removeLease(leaser.call, first, "release");
  await Bun.sleep(5);

  const replaced = await take(leaser, key, { ttl: DOING_TTL, pinned: false });
  if (replaced.kind !== "taken") throw new Error("no replacement taken");

  await sync(a, fixture.url);
  const claim = leasesIn(a.store, "Skills")
    .get(leasePlan("Skills", "001"))
    ?.claims.get(leaser.device);

  expect(claim?.acquired).toBe(iso(replaced.lease.acquired));

  write(a.store, () => releaseOwn(a.store, Date.now(), "Skills", ["001"]));
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "001")).toBeUndefined();
});

test("an offer whose replayed answer names an ended lease takes a fresh one", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const leaser = await openLeaser(a.deps, fixture.url);
  const key = await keyFor(leaser, "Skills", "001");

  const operation = randomId();
  const lost = await take(leaser, key, { ttl: DOING_TTL, pinned: false, operation });
  if (lost.kind !== "taken") throw new Error("no lease taken");

  const now = Date.now();
  write(a.store, () => {
    recordHeld(a.store, now, "Skills", "001", {
      device: leaser.device,
      label: "A",
      acquired: iso(now + 1),
      expires: iso(now + DOING_TTL),
      pinned: false,
      provisional: true,
      operation,
    });

    recordReleased(a.store, now, "Skills", "001", {
      device: leaser.device,
      acquired: iso(lost.lease.acquired),
      by: "someone",
      mode: "break",
    });
  });

  await removeLease(leaser.call, lost.lease, "break");
  await setStatus(a, "001", "DOING");
  await sync(a, fixture.url);

  const claim = leasesIn(a.store, "Skills")
    .get(leasePlan("Skills", "001"))
    ?.claims.get(leaser.device);

  expect(claim?.provisional).toBe(false);
  expect(await holderOf(a, fixture.url, "001")).toBe(leaser.device);
});

test("a break clears a conflict with a holder whose lease was never recorded and has expired", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);

  const leaserA = await openLeaser(a.deps, fixture.url);
  const leaserB = await openLeaser(b.deps, fixture.url);
  const now = Date.now();
  const acquired = iso(now);
  write(b.store, () => {
    recordHeld(b.store, now, "Skills", "001", {
      device: leaserB.device,
      label: "B",
      acquired,
      expires: iso(now + DOING_TTL),
      pinned: false,
      provisional: true,
      operation: randomId(),
    });

    recordConflict(b.store, now, "Skills", "001", {
      device: leaserB.device,
      acquired,
      holder: leaserA.device,
      holderAcquired: iso(now - 1_000),
      holderLabel: "A",
    });
  });

  await setStatus(b, "001", "DOING");
  expect(await breakLease("Skills", "001", envOf(b, fixture))).toEqual({
    ok: true,
    line: "broke lease of A",
  });

  await sync(b, fixture.url);
  expect(await holderOf(b, fixture.url, "001")).toBe(leaserB.device);
});

test("a start whose device keys are missing records a provisional claim instead of none", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);

  const session = await leaseSession({ ...envOf(a, fixture), HOME: join(a.root, ".nokeys") });
  const started = await session.start("Skills", "001");
  session.close();

  expect(started.kind === "provisional" && [started.offline, started.held.provisional]).toEqual([
    false,
    true,
  ]);
});

test("a lease session that outlives its budget still sees the hub", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);

  const leaserB = await openLeaser(b.deps, fixture.url);
  const taken = await take(leaserB, await keyFor(leaserB, "Skills", "001"), {
    ttl: DOING_TTL,
    pinned: false,
  });

  if (taken.kind !== "taken") throw new Error("B took no lease");

  const line = heldLine("B", iso(taken.lease.acquired));
  const opened = Date.now();
  setSystemTime(opened);
  const session = await leaseSession(envOf(a, fixture), BUDGET);
  setSystemTime(opened + PAST_BUDGET);

  const held = await session.held("Skills", ["001", "002"]);
  const refused = await session.start("Skills", "001");
  setSystemTime(opened + 2 * PAST_BUDGET);

  const free = await session.start("Skills", "002");
  session.close();

  expect([...held]).toEqual([["001", line]]);
  expect(refused).toEqual({ kind: "refused", reason: line });
  expect(free.kind).toBe("taken");
});

test("a lease session whose hub stopped after its budget starts provisional", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  await sync(a, fixture.url);

  const opened = Date.now();
  setSystemTime(opened);
  const session = await leaseSession(envOf(a, fixture), BUDGET);
  await fixture.stop();
  setSystemTime(opened + PAST_BUDGET);

  const started = await session.start("Skills", "002");
  session.close();

  expect(started.kind === "provisional" && started.offline).toBe(true);
});

test("pins every id past one budget", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);
  const env = envOf(a, fixture);

  const opened = Date.now();
  setSystemTime(opened);
  onHubRequest(async (seen, answer) => {
    const response = await answer();

    if (seen.method === "PUT" && seen.path.startsWith("/v1/leases/"))
      setSystemTime(opened + PAST_BUDGET);

    return response;
  });

  const lines = await pinPlans("Skills", ["001", "002"], "3d", env, BUDGET);

  const leaser = await openLeaser(a.deps, fixture.url);
  const leases = await hubLeases(leaser.call);
  const holders = await Promise.all(
    ["001", "002"].map(async (id) => leases.get(await keyFor(leaser, "Skills", id))?.holder),
  );

  expect(lines.map((line) => [line.id, line.ok])).toEqual([
    ["001", true],
    ["002", true],
  ]);

  for (const line of lines) expect(line.line).toStartWith(`pinned ${line.id} until `);
  expect(holders).toEqual([leaser.device, leaser.device]);
});

test("a lease call whose deadline falls inside it asks the hub once more", async () => {
  const fixture = await hub();
  const { a, b } = await syncedPair(fixture);

  const leaserB = await openLeaser(b.deps, fixture.url);
  const taken = await take(leaserB, await keyFor(leaserB, "Skills", "001"), {
    ttl: DOING_TTL,
    pinned: false,
  });

  if (taken.kind !== "taken") throw new Error("B took no lease");

  const line = heldLine("B", iso(taken.lease.acquired));
  let now = Date.now();
  setSystemTime(now);

  let late: "answered" | "stalled" | undefined = "answered";
  onHubRequest(async (seen, answer) => {
    const mode = seen.method === "GET" && seen.path === "/v1/leases" ? late : undefined;
    if (mode === undefined) return answer();

    late = undefined;
    const response = mode === "answered" ? await answer() : undefined;

    now += PAST_BUDGET;
    setSystemTime(now);
    if (response === undefined) throw new DOMException("The operation timed out.", "TimeoutError");
    return response;
  });

  const session = await leaseSession(envOf(a, fixture), BUDGET);
  const started = await session.start("Skills", "002");
  const refused = await session.start("Skills", "001");

  late = "stalled";
  const held = await session.held("Skills", ["001"]);
  late = undefined;
  session.close();

  const leaserA = await openLeaser(a.deps, fixture.url);
  const lease = (await hubLeases(leaserA.call)).get(await keyFor(leaserA, "Skills", "002"));

  expect(started.kind === "taken" && started.held.acquired).toBe(iso(lease?.acquired ?? 0));
  expect(lease?.holder).toBe(leaserA.device);
  expect(refused).toEqual({ kind: "refused", reason: line });
  expect([...held]).toEqual([["001", line]]);
});

test("a start whose landed PUT lost its answer replays it, and abandon releases that lease", async () => {
  const fixture = await hub();
  const { a } = await enrolledPair(fixture);

  let now = Date.now();
  setSystemTime(now);

  let lost = true;
  onHubRequest(async (seen, answer) => {
    if (!lost || seen.method !== "PUT" || !seen.path.startsWith("/v1/leases/")) return answer();

    lost = false;
    await answer();

    now += PAST_BUDGET;
    setSystemTime(now);
    throw new DOMException("The operation timed out.", "TimeoutError");
  });

  const session = await leaseSession(envOf(a, fixture), BUDGET);
  const started = await session.start("Skills", "002");
  await session.abandon();
  session.close();

  expect([started.kind, lost]).toEqual(["taken", false]);
  expect(await holderOf(a, fixture.url, "002")).toBeUndefined();
});

test("a lease taken before the switch is renewed and released by its holder, then another device takes it", async () => {
  const fixture = await startHubFixture({ protocolMax: "1" });
  cleanup.push(() => fixture.stop());
  const { a, b } = await syncedPair(fixture);

  const before = await openLeaser(a.deps, fixture.url);
  const key = await keyFor(before, "Skills", "001");
  await takeAndRecord(a, before, "001");
  await setStatus(a, "001", "DOING");
  await sync(a, fixture.url);

  const taken = (await hubLeases(before.call)).get(key);
  if (taken === undefined) throw new Error("A took no lease");

  await fixture.restart({ protocolMax: "2" });
  expect(await sync(a, fixture.url)).toContain("vault now at generation 2");
  expect(await sync(b, fixture.url)).toContain("vault now at generation 2");

  const keys = [await openLeaser(a.deps, fixture.url), await openLeaser(b.deps, fixture.url)];
  expect(await Promise.all(keys.map((leaser) => keyFor(leaser, "Skills", "001")))).toEqual([
    key,
    key,
  ]);

  setSystemTime(taken.acquired + 13 * HOUR);
  await sync(a, fixture.url);

  const leaserB = await openLeaser(b.deps, fixture.url);
  const renewed = (await hubLeases(leaserB.call)).get(key);
  expect(renewed && [renewed.holder, renewed.acquired]).toEqual([taken.holder, taken.acquired]);
  expect(renewed?.expires).toBeGreaterThan(taken.expires);

  const wanted = { ttl: DOING_TTL, pinned: false };
  expect(await take(leaserB, key, wanted)).toEqual({
    kind: "held",
    holder: taken.holder,
    acquired: taken.acquired,
  });

  await setStatus(a, "001", "TODO");
  await sync(a, fixture.url);
  expect(await holderOf(a, fixture.url, "001")).toBeUndefined();

  const after = await take(await openLeaser(b.deps, fixture.url), key, wanted);
  expect(after.kind === "taken" && after.lease.holder).toBe(leaserB.device);
});

async function foundedUnder(generation: Generation) {
  const keys = await signingKeys();
  const wrapping = (await wrappingKeys()).publicKey;
  const device = { id: randomId(), signing: keys.publicKey, wrapping, label: new Uint8Array() };
  const recovery = (await recoveryKeys(generation, recoverySecret())).card;

  const key = epochKey(1);
  const signer = { kind: "device" as const, id: device.id, keys };
  const wire = await signEntry(generation, signer, { kind: "founding", device, recovery, key });
  const membership = await verifyChain([wire], { fingerprint: await rootFingerprint(wire) });
  return { device: device.id, membership, epochKeys: new Map([[1, key]]), key };
}

test("a lease key takes the generation of the vault's founding epoch", async () => {
  const call: Call = async () => ({});
  for (const generation of [1, 2] as const) {
    const founded = await foundedUnder(generation);
    const leaser = await leaserOf(founded, call);
    if (leaser === undefined) throw new Error("no leaser for the founding epoch");

    const under = async (named: Generation) =>
      leaseKey(await subkey(named, founded.key, "leases"), "Skills", "001");

    const key = await keyFor(leaser, "Skills", "001");
    expect(key).toBe(await under(generation));
    expect(key).not.toBe(await under(generation === 1 ? 2 : 1));
  }
});
