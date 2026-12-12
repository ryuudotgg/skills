import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { epochKey, randomId } from "@renga/core";
import type { HubFixture } from "../../../packages/cli/src/test/hub-fixture.ts";
import { toBase64 } from "../src/wire.ts";
import {
  adopt,
  authored,
  count,
  currentKey,
  draftEntry,
  extend,
  deviceEntry,
  hubLog,
  hubPool,
  joinBody,
  newDevice,
  push,
  sealBlob,
  send,
  writable,
} from "./harness.ts";

const { hub: freshHub, vault } = hubPool();

function pendingProtocols(hub: HubFixture): Record<string, number> {
  const db = new Database(join(hub.dir, "hub.db"), { readonly: true });
  try {
    const rows = db
      .query<{ device: string; protocol: number }, []>("SELECT device, protocol FROM pending")
      .all();

    return Object.fromEntries(rows.map((row) => [row.device, row.protocol]));
  } finally {
    db.close();
  }
}

test("the hub answers x-skills-protocol 1 with 426 and the current incarnation header", async () => {
  const { hub, founder } = await vault();

  const signed = await send(hub, founder, "GET", "/v1/leases", undefined, { wire: 1 });
  const bare = await send(hub, undefined, "POST", "/v1/pair", undefined, {
    headers: { "x-skills-protocol": "1" },
  });

  for (const reply of [signed, bare]) {
    expect([reply.status, reply.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
    expect(reply.incarnation).toBe(hub.incarnation);
    expect(reply.headers.get("x-skills-incarnation")).toBeNull();
  }

  expect(hubLog(hub)).toContain("GET /v1/leases 426 - 1\n");
  expect(hubLog(hub)).toContain("POST /v1/pair 426 - 1\n");
});

test("version reports protocol 2 alone and refuses a request of both prefixes", async () => {
  const hub = await freshHub();
  const response = await fetch(`${hub.url}/v1/version`);
  const body = (await response.json()) as Record<string, unknown>;

  const both = { wire: 2, headers: { "x-skills-protocol": "1" } } as const;
  const replies = [
    await send(hub, undefined, "GET", "/v1/version", undefined, both),
    await send(hub, undefined, "POST", "/v1/version", undefined, both),
    await send(hub, undefined, "GET", "/v1/nowhere", undefined, both),
    await send(hub, undefined, "GET", "/v1/version", undefined, { wire: 2, protocol: "1" }),
  ];

  const nowhere = await send(hub, undefined, "GET", "/v1/nowhere", undefined, { wire: 2 });

  expect([body.min, body.max]).toEqual([2, 2]);
  expect(replies.map((reply) => [reply.status, reply.json.reason])).toEqual(
    Array(4).fill([400, "malformed"]),
  );

  expect([nowhere.status, nowhere.json.reason]).toEqual([404, "route"]);
  expect(hubLog(hub)).toContain("GET - 404 - 2\n");
  expect(hubLog(hub)).toContain("GET /v1/version 200 - 2\n");
});

test("a join completes over protocol 2 and keeps the protocol it spoke", async () => {
  const v = await vault();
  const joiner = await newDevice("joiner");
  const invite = randomId();
  const body = await joinBody(joiner, invite);

  const posted = await send(v.hub, undefined, "POST", "/v1/pair", body, { wire: 2 });
  const again = await send(v.hub, undefined, "POST", "/v1/pair", body, { wire: 2 });
  const overOne = await send(v.hub, undefined, "POST", "/v1/pair", body, { wire: 1 });
  const waiting = await send(v.hub, joiner, "GET", `/v1/pair/${invite}`, undefined, { wire: 2 });
  const listed = await send(v.hub, v.founder, "GET", "/v1/pending", undefined, { wire: 2 });

  expect([posted.status, posted.json, posted.headers.get("x-renga-incarnation")]).toEqual([
    202,
    { state: "pending" },
    v.hub.incarnation,
  ]);

  expect([again.status, again.json]).toEqual([202, { state: "pending" }]);
  expect([overOne.status, overOne.text]).toEqual([426, "hub speaks 2..2, this release speaks 1"]);
  expect([waiting.status, waiting.json.state]).toEqual([200, "pending"]);
  expect([listed.status, listed.json.requests]).toEqual([200, [body]]);
  expect(pendingProtocols(v.hub)).toEqual({ [joiner.id]: 2 });

  const entry = await deviceEntry(v, joiner, invite);
  const admitted = await send(
    v.hub,
    v.founder,
    "POST",
    "/v1/membership",
    { from: v.entries.length, entries: [toBase64(entry)] },
    { wire: 2 },
  );

  expect(admitted.status).toBe(200);
  await adopt(v, entry);

  const enrolled = await send(v.hub, joiner, "GET", `/v1/pair/${invite}`, undefined, { wire: 2 });
  const member = await send(v.hub, joiner, "GET", "/v1/leases", undefined, { wire: 2 });

  expect([enrolled.status, enrolled.json]).toEqual([200, { state: "enrolled", entry: 1 }]);
  expect(member.status).toBe(200);
});

test("a request carrying both prefixes is malformed and answered under x-renga-", async () => {
  const { hub, founder } = await vault();
  const mixed = { headers: { "x-skills-protocol": "1" }, wire: 2 } as const;

  const signed = await send(hub, founder, "GET", "/v1/leases", undefined, mixed);
  const join = await send(
    hub,
    undefined,
    "POST",
    "/v1/pair",
    await joinBody(await newDevice("joiner"), randomId()),
    mixed,
  );

  expect([signed.status, signed.json.reason]).toEqual([400, "malformed"]);
  expect([join.status, join.json.reason]).toEqual([400, "malformed"]);
  expect(signed.incarnation).toBe(hub.incarnation);
  expect(signed.headers.get("x-skills-incarnation")).toBeNull();
  expect(hubLog(hub)).toContain("GET /v1/leases 400 - -\n");
});

test("a protocol number its prefix does not carry is malformed, one past the range is 426", async () => {
  const { hub, founder } = await vault();

  const renga = await send(hub, founder, "GET", "/v1/leases", undefined, {
    wire: 2,
    protocol: "1",
  });

  const skills = await send(hub, founder, "GET", "/v1/leases", undefined, {
    wire: 1,
    protocol: "2",
  });

  const ahead = await send(hub, founder, "GET", "/v1/leases", undefined, {
    wire: 2,
    protocol: "3",
  });

  expect([renga.status, renga.json.reason]).toEqual([400, "malformed"]);
  expect([skills.status, skills.json.reason]).toEqual([400, "malformed"]);
  expect([ahead.status, ahead.text]).toEqual([426, "hub speaks 2..2, this release speaks 3"]);
  expect(ahead.incarnation).toBe(hub.incarnation);
  expect(ahead.headers.get("x-skills-incarnation")).toBeNull();
});

test("a join pending under protocol 1 is dropped at start and starts again, one under 2 is kept", async () => {
  const v = await vault();
  const [old, current] = [await newDevice("old"), await newDevice("current")];
  const invite = randomId();
  const body = await joinBody(old, invite);

  expect((await send(v.hub, undefined, "POST", "/v1/pair", body)).status).toBe(202);
  expect(
    (await send(v.hub, undefined, "POST", "/v1/pair", await joinBody(current, invite))).status,
  ).toBe(202);

  await v.hub.restart({
    stopped: () => writable(v.hub, `UPDATE pending SET protocol = 1 WHERE device = '${old.id}'`),
  });

  const listed = await send(v.hub, v.founder, "GET", "/v1/pending");
  const dropped = await send(v.hub, old, "GET", `/v1/pair/${invite}`);
  const kept = await send(v.hub, current, "GET", `/v1/pair/${invite}`);

  expect([listed.status, (listed.json.requests as unknown[]).length]).toEqual([200, 1]);
  expect([dropped.status, dropped.json.reason]).toEqual([401, "device-unknown"]);
  expect([kept.status, kept.json.state]).toEqual([200, "pending"]);
  expect(pendingProtocols(v.hub)).toEqual({ [current.id]: 2 });

  const again = await send(v.hub, undefined, "POST", "/v1/pair", body);

  expect([again.status, again.json]).toEqual([202, { state: "pending" }]);
  expect(pendingProtocols(v.hub)).toEqual({ [old.id]: 2, [current.id]: 2 });
});

test("a store from before the protocol column drops its joins at start", async () => {
  const v = await vault();
  const joiner = await newDevice("joiner");

  expect(
    (await send(v.hub, undefined, "POST", "/v1/pair", await joinBody(joiner, randomId()))).status,
  ).toBe(202);

  await v.hub.restart({
    stopped: () =>
      writable(v.hub, "ALTER TABLE pending DROP COLUMN protocol; PRAGMA user_version = 0"),
  });

  expect(pendingProtocols(v.hub)).toEqual({});
});

test("a protocol 2 request ignores a stray x-skills- header other than the protocol", async () => {
  const { hub, founder } = await vault();

  const reply = await send(hub, founder, "GET", "/v1/leases", undefined, {
    headers: { "x-skills-device": randomId() },
  });

  expect(reply.status).toBe(200);
  expect(hubLog(hub)).toContain(`GET /v1/leases 200 ${founder.id} 2\n`);
});

for (const marker of [1, 3])
  test(`marker ${marker} is refused on events, blobs and membership entries before any insert`, async () => {
    const v = await vault();
    const key = currentKey(v);

    const event = await authored(v.founder, key, { kind: "note" });
    const id = randomId();
    const blob = Buffer.from(await sealBlob(key, id, "plan text"), "base64");
    const entry = await draftEntry(v, v.founder, { kind: "epoch", key: epochKey(2) });

    event.envelope[0] = marker;
    blob[0] = marker;
    entry[0] = marker;

    const pushed = await push(v, v.founder, [event]);
    const stored = await send(v.hub, v.founder, "PUT", `/v1/blobs/${id}`, {
      envelope: toBase64(blob),
    });

    const extended = await extend(v, entry);

    expect([pushed.status, pushed.json.reason]).toEqual([400, "envelope-version"]);
    expect([stored.status, stored.json.reason]).toEqual([400, "envelope-version"]);
    expect([extended.status, extended.json.reason]).toEqual([400, "malformed"]);
    expect([count(v.hub, "events"), count(v.hub, "blobs"), count(v.hub, "membership")]).toEqual([
      0, 0, 1,
    ]);
  });
