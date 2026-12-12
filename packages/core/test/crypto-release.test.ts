import { expect, test } from "bun:test";
import * as core from "@renga/core";
import { EpochKey, eventHash, open, parseId, subkey, verifyChain, verifyEvent } from "@renga/core";
import { fromHex, hex } from "../src/crypto/bytes.ts";
import { seeded, verifies, wrapBundleWith } from "../src/crypto/keys.ts";
import { deriveFounding, deriveNames, replaying } from "./crypto-vectors.ts";
import { refusal, eventFrom, openRaw, opensUnder } from "./crypto-fixtures.ts";
import { names, generation2 as founding } from "./v2.2.0.json";

test("v2.2.0 derives the same keys, signatures, founding entry and event byte for byte", async () => {
  expect(await deriveNames(replaying(names.entropy), names.message)).toEqual(names);
  expect(founding).toEqual(await deriveFounding(replaying(founding.entropy)));
});

test("v2.2.0 label vectors match the keys used for sealing, leases, recovery and wraps", async () => {
  const secret = fromHex(names.secret);
  const key = new EpochKey(1, secret);
  const lease = new TextEncoder().encode("Skills/620");
  const { labels } = names;
  for (const purpose of ["events", "blobs", "labels"] as const)
    expect(await opensUnder(labels[purpose], await subkey(key, purpose))).toEqual([1, 2, 3]);

  const leaseRaw = await crypto.subtle.importKey(
    "raw",
    fromHex(labels.leases),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const leaseMac = hex(new Uint8Array(await crypto.subtle.sign("HMAC", leaseRaw, lease)));
  const leases = await subkey(key, "leases");
  expect(await core.leaseKey(leases, "Skills", "620")).toBe(leaseMac);

  const recovery = await core.recoveryKeys(secret);
  const signing = await seeded("Ed25519", fromHex(labels.recoverSign), false);
  const wrapping = await seeded("X25519", fromHex(labels.recoverWrap), false);
  expect(hex(recovery.signing.publicKey)).toBe(hex(signing.publicKey));
  expect(hex(recovery.wrapping.publicKey)).toBe(hex(wrapping.publicKey));

  const ephemeral = replaying([names.entropy[3]!, "00".repeat(core.ENVELOPE.nonce)]);
  const recipient = {
    id: parseId(founding.founder),
    wrapping: fromHex(names.wrappingPublic),
  };

  const wrap = await wrapBundleWith(ephemeral.entropy, recipient, [key]);
  const bundle = await openRaw(labels.wrap, wrap.envelope, `vault/1/${recipient.id}`);
  expect(hex(wrap.ephemeral)).toBe(names.ephemeral);
  expect(hex(new Uint8Array(bundle))).toBe(`00010001${names.secret}`);
});

test("v2.2.0 signatures verify only in their own domain", async () => {
  const message = new TextEncoder().encode(names.message);
  const publicKey = fromHex(names.signingPublic);
  const domains = ["request", "join", "event", "entry"] as const;
  for (const domain of domains) {
    const signature = fromHex(names.signatures[domain]);
    const elsewhere = domains.filter((name) => name !== domain);

    expect(await verifies(domain, publicKey, message, signature)).toBe(true);

    for (const name of elsewhere)
      expect(await verifies(name, publicKey, message, signature)).toBe(false);
  }
});

test("the v2.2.0 chain and event verify and their sealed contents open", async () => {
  const membership = await verifyChain([fromHex(founding.entry)], {
    fingerprint: fromHex(founding.fingerprint),
  });

  const key = new EpochKey(1, fromHex(founding.epochSecret));
  const envelope = fromHex(founding.envelope.envelope);
  const event = eventFrom(founding.event);
  const label = fromHex(founding.label);

  expect([envelope[0], event.envelope[0], fromHex(founding.entry)[0], label[0]]).toEqual([
    2, 2, 2, 2,
  ]);

  const plaintext = await open(key, "events", envelope, founding.envelope.associated);
  expect(new TextDecoder().decode(plaintext)).toBe(founding.envelope.plaintext);

  expect(await refusal(() => verifyEvent(membership, event))).toBe("none");
  expect(hex(await eventHash(event))).toBe(founding.hash);

  const opened = await open(key, "labels", label, founding.founder);
  expect(new TextDecoder().decode(opened)).toBe("MacBook");
});
