import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { Database } from "bun:sqlite";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionPolicy, TranscriptRecord } from "@renga/core";
import * as packing from "../plans/compressed.ts";
import { blobBytes } from "../plans/store.ts";
import { chunkTranscripts } from "../sessions/chunks.ts";
import { sessionLines } from "../sessions/ledger.ts";
import { localLinks } from "../sessions/policy.ts";
import { planDigests } from "../sessions/show.ts";
import { startHubFixture, type HubFixture } from "../test/hub-fixture.ts";
import {
  age,
  blobText,
  sessionsMachine,
  setPolicy,
  transcripts,
  type SessionsMachine,
} from "../test/sessions-fixture.ts";
import { relocate, relocatedSources } from "../test/sessions-fixture.ts";
import { connect } from "./client.ts";
import {
  enrolled as current,
  init,
  invite,
  join as joinVault,
  settle,
  type Deps,
} from "./enroll.ts";
import { keyStore } from "./keys.ts";
import { LONG_BUDGET, reseed, statusVerb, syncVerb } from "./sync.ts";

setDefaultTimeout(60_000);

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Machine = SessionsMachine & {
  deps: Deps;
  lines: string[];
  failing: Set<string>;
  refusing: Set<string>;
};

async function hub(): Promise<HubFixture> {
  const started = await startHubFixture();
  cleanup.push(() => started.stop());
  return started;
}

async function machine(policy?: SessionPolicy): Promise<Machine> {
  const m = await sessionsMachine(policy);
  cleanup.push(m.close);

  const lines: string[] = [];
  const failing = new Set<string>();
  const refusing = new Set<string>();
  const flaky = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const route = `${request.method} ${new URL(request.url).pathname.replace(/[0-9a-f]{32}$/, ":id")}`;
    if (failing.has(route)) throw new TypeError("fetch failed");
    if (refusing.has(route))
      return Response.json({ reason: "too-large", message: "too large" }, { status: 413 });

    return fetch(request);
  }) as typeof fetch;

  const deps: Deps = {
    store: m.store,
    keys: keyStore(
      { HOME: join(m.root, ".keys"), HUB_KEYS: "file", PATH: process.env.PATH },
      "linux",
    ),
    connect: (url, deadline) => connect(url, "local", flaky, undefined, deadline),
    now: Date.now,
    sleep: async () => {},
    out: (line) => lines.push(line),
  };

  return { ...m, deps, lines, failing, refusing };
}

async function enrolled(fixture: HubFixture, policy?: SessionPolicy): Promise<Machine> {
  const m = await machine(policy);
  await init(m.deps, fixture.url, fixture.initCode ?? "", "A");
  return m;
}

async function joined(fixture: HubFixture, a: Machine): Promise<Machine> {
  const b = await machine();
  a.lines.length = 0;
  await invite(a.deps, fixture.url, { label: "B", lasts: 24 * 60 * 60 * 1000, wait: false });

  const token = (a.lines.at(-1) ?? "").split(" ").at(-1) ?? "";
  const approve = async () => void (await settle(a.deps, await current(a.deps, fixture.url)));
  await joinVault({ ...b.deps, sleep: approve }, fixture.url, token);
  return b;
}

async function sync(m: Machine, url: string, env: NodeJS.ProcessEnv | undefined = m.env) {
  m.lines.length = 0;
  await syncVerb(m.deps, url, { env, budget: LONG_BUDGET, publishQuarantine: false, quiet: false });
  return [...m.lines];
}

function hubCount(fixture: HubFixture, table: "blobs" | "events"): number {
  const db = new Database(join(fixture.dir, "hub.db"), { readonly: true });
  try {
    return (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function withheldTypes(m: Machine): string[] {
  const rows = m.store.db
    .query("SELECT type FROM events WHERE withheld = 1 ORDER BY seq")
    .all() as { type: string }[];

  return rows.map((row) => row.type);
}

test("a sync records and uploads a redacted chunk and digest, and withholds the off session", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);

  await sync(m, fixture.url);

  expect(transcripts(m.store)).toHaveLength(1);
  expect(hubCount(fixture, "blobs")).toBe(2);
  expect(withheldTypes(m)).toEqual(["session", "session-stats"]);
});

test("a quiet sync neither scans nor chunks", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);

  await syncVerb(m.deps, fixture.url, {
    env: m.env,
    budget: LONG_BUDGET,
    publishQuarantine: false,
    quiet: true,
  });

  expect(transcripts(m.store)).toHaveLength(0);
});

test("lowering deletes every pushed chunk and digest once, keeping the events", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);
  await sync(m, fixture.url);

  const events = hubCount(fixture, "events");
  setPolicy(m, "stats");

  expect(await sync(m, fixture.url)).toContain("deleted 2 blobs");
  expect(hubCount(fixture, "blobs")).toBe(0);
  expect(hubCount(fixture, "events")).toBeGreaterThan(events);
  expect((await sync(m, fixture.url)).some((line) => line.startsWith("deleted"))).toBe(false);

  m.lines.length = 0;
  await statusVerb(m.deps, fixture.url, "local");
  expect(m.lines).toContain("transcripts: 0 chunks pending, 0 withheld");
});

test("a chunk sealed before its policy dropped is unsealed and never leaves", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);

  m.failing.add("PUT /v1/blobs/:id");
  await expect(sync(m, fixture.url)).rejects.toThrow();
  expect(
    m.store.db
      .query("SELECT author IS NOT NULL AS sealed FROM events WHERE type = 'transcript'")
      .get(),
  ).toEqual({ sealed: 1 });

  setPolicy(m, "stats");
  await sync(m, fixture.url, undefined);

  expect(hubCount(fixture, "blobs")).toBe(0);
  expect(withheldTypes(m)).toContain("transcript");
  expect(m.store.db.query("SELECT count(*) AS n FROM blob_uploads").get()).toEqual({ n: 0 });
});

test("a full chunk not sent before a drop to redacted is withheld, and its text leaves no digest", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture, "full");
  chunkTranscripts(m.store, m.plans, m.env, {
    deadline: Number.POSITIVE_INFINITY,
    bytes: Number.POSITIVE_INFINITY,
  });

  setPolicy(m, "redacted");
  await sync(m, fixture.url, undefined);

  expect(hubCount(fixture, "blobs")).toBe(0);
  expect(withheldTypes(m)).toContain("transcript");

  appendFileSync(m.claude, '{"type":"user","message":{"content":"later"}}\n');
  age(m.claude);
  await sync(m, fixture.url);
  expect(hubCount(fixture, "blobs")).toBe(2);
  expect(blobText(m.store, transcripts(m.store).at(-1)?.digest ?? "")).not.toContain("AWS key");
});

test("blobs uploaded before their event was refused are deleted once the policy drops", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);
  chunkTranscripts(m.store, m.plans, m.env, {
    deadline: Number.POSITIVE_INFINITY,
    bytes: Number.POSITIVE_INFINITY,
  });

  m.failing.add("POST /v1/events");
  await expect(sync(m, fixture.url, undefined)).rejects.toThrow();
  expect(hubCount(fixture, "blobs")).toBe(2);
  m.failing.clear();

  setPolicy(m, "stats");
  expect(await sync(m, fixture.url, undefined)).toContain("deleted 2 blobs");
  expect(hubCount(fixture, "blobs")).toBe(0);
});

test("a pushed full chunk is deleted when the policy drops to redacted, its digest kept", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture, "full");
  await sync(m, fixture.url);

  setPolicy(m, "redacted");

  expect(await sync(m, fixture.url, undefined)).toContain("deleted 1 blobs");
  expect(hubCount(fixture, "blobs")).toBe(1);
});

test("a blob an older hub refuses as too large stays queued and goes out once it is accepted", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);

  m.refusing.add("PUT /v1/blobs/:id");
  expect(await sync(m, fixture.url)).toContain(
    "held 2 blobs the hub refuses as too large, upgrade the hub to send them",
  );

  expect(m.store.db.query("SELECT count(*) AS n FROM blob_uploads").get()).toEqual({ n: 2 });

  m.lines.length = 0;
  await statusVerb(m.deps, fixture.url, "local");
  expect(m.lines).toContain("transcripts: 1 chunks pending, 0 withheld");

  m.refusing.clear();
  await sync(m, fixture.url, undefined);
  expect(hubCount(fixture, "blobs")).toBe(2);
});

test("a full chunk uploaded before its event was refused loses both blobs when the policy drops to redacted", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture, "full");
  chunkTranscripts(m.store, m.plans, m.env, {
    deadline: Number.POSITIVE_INFINITY,
    bytes: Number.POSITIVE_INFINITY,
  });

  m.failing.add("POST /v1/events");
  await expect(sync(m, fixture.url, undefined)).rejects.toThrow();
  m.failing.clear();

  setPolicy(m, "redacted");
  expect(await sync(m, fixture.url, undefined)).toContain("deleted 2 blobs");
  expect(hubCount(fixture, "blobs")).toBe(0);
});

test("a reseed unseals a chunk whose policy dropped before it pushes the history", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);

  m.failing.add("PUT /v1/blobs/:id");
  await expect(sync(m, fixture.url)).rejects.toThrow();

  setPolicy(m, "stats");
  await reseed(m.deps, fixture.url);

  expect(hubCount(fixture, "blobs")).toBe(0);
  expect(
    m.store.db
      .query("SELECT author IS NULL AS unsealed FROM events WHERE type = 'transcript'")
      .get(),
  ).toEqual({ unsealed: 1 });
});

test("another device sends a deletion whose author lost its DELETE", async () => {
  const fixture = await hub();
  const a = await enrolled(fixture);
  await sync(a, fixture.url);
  const b = await joined(fixture, a);

  setPolicy(a, "stats");
  a.failing.add("DELETE /v1/blobs/:id");
  await expect(sync(a, fixture.url, undefined)).rejects.toThrow();
  expect(hubCount(fixture, "blobs")).toBe(2);

  expect(await sync(b, fixture.url, undefined)).not.toContain("deleted 2 blobs");
  expect(hubCount(fixture, "blobs")).toBe(0);
});

test("a joined machine fetches another machine's chunk blobs, and fetches a dropped one again", async () => {
  const fixture = await hub();
  const a = await enrolled(fixture);
  appendFileSync(a.claude, '{"type":"user","message":{"role":"user","content":"only on A"}}\n');
  age(a.claude);
  await sync(a, fixture.url);

  const chunk = transcripts(a.store).at(-1)!;
  const b = await joined(fixture, a);
  rmSync(b.claude);
  await sync(b, fixture.url);
  expect(blobText(b.store, chunk.sha256)).toContain("only on A");

  expect(blobText(b.store, chunk.digest)).toContain("Prompt: only on A");
  expect(planDigests(b.store, sessionLines(b.store, localLinks(b.plans)), "Alpha", "001")).toBe(
    `Session claude claude-fixture\n${blobText(b.store, chunk.digest)}`,
  );

  b.store.db.run("DELETE FROM blobs WHERE sha256 = ?", [chunk.sha256]);
  await sync(b, fixture.url);
  expect(blobText(b.store, chunk.sha256)).toContain("only on A");
});

function hubEnvelope(fixture: HubFixture, locator: string): Uint8Array {
  const db = new Database(join(fixture.dir, "hub.db"), { readonly: true });
  try {
    return (
      db.query("SELECT envelope FROM blobs WHERE id = ?").get(locator) as {
        envelope: Uint8Array;
      }
    ).envelope;
  } finally {
    db.close();
  }
}

test("a joined machine restores a chunk sealed raw by the previous release and a compressed one byte for byte", async () => {
  const fixture = await hub();
  const a = await enrolled(fixture);
  const said = (word: string) =>
    `{"type":"user","message":{"role":"user","content":"${`${word} said the same thing again `.repeat(4000)}"}}\n`;

  const raw = spyOn(packing, "compressed").mockImplementation((content) => content);
  cleanup.push(() => raw.mockRestore());

  appendFileSync(a.claude, said("raw"));
  age(a.claude);
  await sync(a, fixture.url);
  raw.mockRestore();

  appendFileSync(a.claude, said("packed"));
  age(a.claude);
  writeFileSync(join(a.plans, "Alpha", "ctx-plain.md"), "the same plan line\n".repeat(4000));
  await sync(a, fixture.url);

  const [old, packed] = transcripts(a.store).slice(-2) as [TranscriptRecord, TranscriptRecord];
  expect(hubEnvelope(fixture, old.blob).length).toBeGreaterThan(old.bytes);
  expect(hubEnvelope(fixture, packed.blob).length).toBeLessThan(packed.bytes / 4);

  const digest = blobBytes(a.store.db, packed.digest)!;
  expect(hubEnvelope(fixture, packed.digestBlob).length).toBeLessThan(digest.length);

  const plan = a.store.db
    .query("SELECT locator, size FROM revisions WHERE path = 'Alpha/ctx-plain.md'")
    .get() as { locator: string; size: number };

  expect(hubEnvelope(fixture, plan.locator).length).toBeGreaterThan(plan.size);

  const b = await joined(fixture, a);
  rmSync(b.claude);
  await sync(b, fixture.url);

  for (const sha256 of [old.sha256, packed.sha256, packed.digest]) {
    const sent = blobBytes(a.store.db, sha256);
    expect(sent).toBeDefined();
    expect(blobBytes(b.store.db, sha256)).toEqual(sent!);
  }
});

test("a relocated checkout's sync reads relocations.tsv once and redacts the moved env value", async () => {
  const fixture = await hub();
  const m = await enrolled(fixture);
  const value = "Zq8vT3nW6pR1yK4mH2";
  const { old } = await relocatedSources(m, `DEPLOY_KEY=${value}`);
  relocate(m, old, join(m.root, "new/Alpha"));

  appendFileSync(m.claude, `{"type":"user","message":{"content":"deploy with ${value}"}}\n`);
  age(m.claude);

  const read = spyOn(fs, "readFileSync");
  cleanup.push(() => read.mockRestore());
  await sync(m, fixture.url);

  const reads = read.mock.calls.filter(([path]) => String(path).endsWith("relocations.tsv"));
  expect(reads).toHaveLength(1);

  const [only] = transcripts(m.store);
  expect(blobText(m.store, only?.sha256 ?? "")).toContain("deploy with [redacted:env]");
  expect(blobText(m.store, only?.digest ?? "").includes(value)).toBe(false);
});
