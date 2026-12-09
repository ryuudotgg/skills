import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { randomId } from "@renga/core";
import type { HubFixture } from "../../../packages/cli/src/test/hub-fixture.ts";
import { rangeOf } from "../src/protocol.ts";
import { toBase64 } from "../src/wire.ts";
import {
  adopt,
  deviceEntry,
  foundVault,
  hubLog,
  hubPool,
  joinBody,
  newDevice,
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

test("a signed route answers alike over both protocols, under the prefix each request used", async () => {
  const { hub, founder } = await vault();

  const first = await send(hub, founder, "GET", "/v1/leases", undefined, { wire: 1 });
  const second = await send(hub, founder, "GET", "/v1/leases", undefined, { wire: 2 });

  expect([first.status, second.status]).toEqual([200, 200]);
  expect(second.text).toBe(first.text);

  expect(
    [first, second].map((reply) => [
      reply.headers.get("x-skills-incarnation"),
      reply.headers.get("x-renga-incarnation"),
    ]),
  ).toEqual([
    [hub.incarnation, null],
    [null, hub.incarnation],
  ]);

  expect(hubLog(hub)).toContain(`GET /v1/leases 200 ${founder.id} 1\n`);
  expect(hubLog(hub)).toContain(`GET /v1/leases 200 ${founder.id} 2\n`);
});

test("version reports protocols 1 to 2 and refuses a request of both prefixes", async () => {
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

  expect([body.min, body.max]).toEqual([1, 2]);
  expect(replies.map((reply) => [reply.status, reply.json.reason])).toEqual(
    Array(4).fill([400, "malformed"]),
  );

  expect([nowhere.status, nowhere.json.reason]).toEqual([404, "route"]);
  expect(hubLog(hub)).toContain("GET - 404 - 2\n");
  expect(hubLog(hub)).toContain("GET /v1/version 200 - 1\n");
});

test("a join completes over protocol 2 and keeps the protocol it spoke", async () => {
  const v = await vault();
  const joiner = await newDevice("joiner");
  const invite = randomId();
  const body = await joinBody(joiner, invite, undefined, 2);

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
  expect([overOne.status, overOne.json.reason]).toEqual([401, "join-signature"]);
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

test("a join signed under generation 1 is refused over protocol 2", async () => {
  const { hub } = await vault();
  const body = await joinBody(await newDevice("joiner"), randomId());

  const refused = await send(hub, undefined, "POST", "/v1/pair", body, { wire: 2 });

  expect([refused.status, refused.json.reason]).toEqual([401, "join-signature"]);
});

test("a request signed under the other generation's domain is refused", async () => {
  const { hub, founder } = await vault();

  const twoUnderOne = await send(hub, founder, "GET", "/v1/leases", undefined, {
    wire: 2,
    domain: 1,
  });

  const oneUnderTwo = await send(hub, founder, "GET", "/v1/leases", undefined, {
    wire: 1,
    domain: 2,
  });

  expect([twoUnderOne.status, twoUnderOne.json.reason]).toEqual([401, "signature"]);
  expect([oneUnderTwo.status, oneUnderTwo.json.reason]).toEqual([401, "signature"]);
});

test("a request carrying both prefixes is malformed and answered under x-skills-", async () => {
  const { hub, founder } = await vault();
  const mixed = { headers: { "x-skills-protocol": "1" }, wire: 2 } as const;

  const signed = await send(hub, founder, "GET", "/v1/leases", undefined, mixed);
  const join = await send(
    hub,
    undefined,
    "POST",
    "/v1/pair",
    await joinBody(await newDevice("joiner"), randomId(), undefined, 2),
    mixed,
  );

  expect([signed.status, signed.json.reason]).toEqual([400, "malformed"]);
  expect([join.status, join.json.reason]).toEqual([400, "malformed"]);
  expect(signed.incarnation).toBe(hub.incarnation);
  expect(signed.headers.get("x-renga-incarnation")).toBeNull();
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
  expect([ahead.status, ahead.text]).toEqual([426, "hub speaks 1..2, this release speaks 3"]);
  expect(ahead.incarnation).toBe(hub.incarnation);
  expect(ahead.headers.get("x-renga-incarnation")).toBeNull();
});

test("a hub held at protocol 1 reports max 1 and refuses protocol 2 with the 426", async () => {
  const v = await foundVault(await freshHub({ protocolMax: "1" }));

  const version = (await (await fetch(`${v.hub.url}/v1/version`)).json()) as Record<
    string,
    unknown
  >;

  const two = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, { wire: 2 });
  const join = await send(
    v.hub,
    undefined,
    "POST",
    "/v1/pair",
    await joinBody(await newDevice("joiner"), randomId(), undefined, 2),
    { wire: 2 },
  );

  const one = await send(v.hub, v.founder, "GET", "/v1/leases", undefined, { wire: 1 });
  const discovered = await send(v.hub, undefined, "GET", "/v1/version", undefined, { wire: 2 });

  expect([version.min, version.max]).toEqual([1, 1]);
  expect([discovered.status, discovered.json.max]).toEqual([200, 1]);
  expect(one.status).toBe(200);

  expect([two.status, two.text]).toEqual([426, "hub speaks 1..1, this release speaks 2"]);
  expect([join.status, join.text]).toEqual([426, "hub speaks 1..1, this release speaks 2"]);
  expect([two.incarnation, two.headers.get("x-renga-incarnation")]).toEqual([
    v.hub.incarnation,
    null,
  ]);

  expect(hubLog(v.hub)).toContain("GET /v1/leases 426 - 2\n");
});

test("HUB_PROTOCOL_MAX takes 1 or 2 and defaults to 2", () => {
  expect(rangeOf(undefined)).toEqual({ min: 1, max: 2 });
  expect(rangeOf("1")).toEqual({ min: 1, max: 1 });
  expect(rangeOf("2")).toEqual({ min: 1, max: 2 });
  expect(() => rangeOf("3")).toThrow("HUB_PROTOCOL_MAX is 1 or 2, not 3");
});

test("a store from before the protocol column keeps its joins at protocol 1", async () => {
  const v = await vault();
  const joiner = await newDevice("joiner");
  const body = await joinBody(joiner, randomId());

  expect((await send(v.hub, undefined, "POST", "/v1/pair", body)).status).toBe(202);

  await v.hub.restart({
    stopped: () =>
      writable(v.hub, "ALTER TABLE pending DROP COLUMN protocol; PRAGMA user_version = 0"),
  });

  const again = await send(v.hub, undefined, "POST", "/v1/pair", body);

  expect(pendingProtocols(v.hub)).toEqual({ [joiner.id]: 1 });
  expect([again.status, again.json]).toEqual([202, { state: "pending" }]);
});
