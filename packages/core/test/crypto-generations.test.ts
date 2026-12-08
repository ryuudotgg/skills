import { expect, test } from "bun:test";
import * as core from "@renga/core";
import {
  EpochKey,
  NAMES,
  eventHash,
  decodeRecovery,
  encodeRecovery,
  epochKey,
  open,
  parseId,
  rootFingerprint,
  seal,
  signEntry,
  signEvent,
  signingKeys,
  subkey,
  verifyChain,
  verifyEvent,
  wrappingKeys,
  type Generation,
} from "@renga/core";
import { NO_HASH } from "../src/crypto/authored.ts";
import { fromHex, hex, systemEntropy } from "../src/crypto/bytes.ts";
import { hkdf, sealWith } from "../src/crypto/envelope.ts";
import {
  bundlePlaintext,
  seeded,
  signAs,
  unwrapBundle,
  verifies,
  wrapBundleWith,
} from "../src/crypto/keys.ts";
import vectors from "../src/crypto/vectors.json";
import { replaying } from "./crypto-vectors.ts";
import {
  refusal,
  eventFrom,
  chainWires,
  vault,
  authored,
  founderOrMemberKeys,
  founderSigner,
  newCard,
  openRaw,
  opensUnder,
  beforeRevocation,
} from "./crypto-fixtures.ts";

const GENERATIONS = [1, 2] as const;

const otherThan = (generation: Generation): Generation => (generation === 1 ? 2 : 1);

test("each generation holds exactly its protocol names", () => {
  expect(NAMES).toEqual({
    1: {
      labels: {
        events: "skills-hub/events/v1",
        blobs: "skills-hub/blobs/v1",
        labels: "skills-hub/labels/v1",
        leases: "skills-hub/leases/v1",
        wrap: "skills-hub/wrap/v1",
        recoverSign: "skills-hub/recover/sign/v1",
        recoverWrap: "skills-hub/recover/wrap/v1",
      },
      domains: {
        request: "skills-hub/request/v1",
        join: "skills-hub/join/v1",
        event: "skills-hub/event/v1",
        entry: "skills-hub/entry/v1",
      },
      header: "x-skills-",
      keychain: "skills-hub",
    },
    2: {
      labels: {
        events: "renga/events/v2",
        blobs: "renga/blobs/v2",
        labels: "renga/labels/v2",
        leases: "renga/leases/v2",
        wrap: "renga/wrap/v2",
        recoverSign: "renga/recover/sign/v2",
        recoverWrap: "renga/recover/wrap/v2",
      },
      domains: {
        request: "renga/request/v2",
        join: "renga/join/v2",
        event: "renga/event/v2",
        entry: "renga/entry/v2",
      },
      header: "x-renga-",
      keychain: "renga",
    },
  } as const);
});

test("every generation 2 key and signature differs from its generation 1 value", () => {
  const { labels, signatures } = vectors.names;
  const label = Object.keys(labels[1]) as (keyof (typeof labels)[1])[];
  const domain = Object.keys(signatures[1]) as (keyof (typeof signatures)[1])[];

  expect(label).toHaveLength(7);
  expect(domain).toHaveLength(4);
  for (const name of label) expect(labels[2][name]).not.toBe(labels[1][name]);
  for (const name of domain) expect(signatures[2][name]).not.toBe(signatures[1][name]);
});

test("each generation's label vectors are what subkey, leaseKey, recoveryKeys and wrapBundle derive", async () => {
  const { names } = vectors;
  const secret = fromHex(names.secret);
  const key = new EpochKey(1, secret);
  const lease = new TextEncoder().encode("Skills/620");
  for (const generation of GENERATIONS) {
    const labels = names.labels[generation];
    for (const purpose of ["events", "blobs", "labels"] as const)
      expect(await opensUnder(labels[purpose], await subkey(generation, key, purpose))).toEqual([
        1, 2, 3,
      ]);

    const leaseRaw = await crypto.subtle.importKey(
      "raw",
      fromHex(labels.leases),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const leaseMac = hex(new Uint8Array(await crypto.subtle.sign("HMAC", leaseRaw, lease)));
    const leases = await subkey(generation, key, "leases");
    expect(await core.leaseKey(leases, "Skills", "620")).toBe(leaseMac);

    const recovery = await core.recoveryKeys(generation, secret);
    const signing = await seeded("Ed25519", fromHex(labels.recoverSign), false);
    const wrapping = await seeded("X25519", fromHex(labels.recoverWrap), false);
    expect(hex(recovery.signing.publicKey)).toBe(hex(signing.publicKey));
    expect(hex(recovery.wrapping.publicKey)).toBe(hex(wrapping.publicKey));

    const ephemeral = replaying([names.entropy[3]!, "00".repeat(core.ENVELOPE.nonce)]);
    const recipient = {
      id: parseId(vectors.wrap.recipient),
      wrapping: fromHex(names.wrappingPublic),
    };

    const wrap = await wrapBundleWith(ephemeral.entropy, generation, recipient, [key]);
    const bundle = await openRaw(labels.wrap, wrap.envelope, `vault/1/${recipient.id}`);
    expect(hex(wrap.ephemeral)).toBe(names.ephemeral);
    expect(hex(new Uint8Array(bundle))).toBe(`00010001${names.secret}`);
  }
});

test("each generation's signature vectors verify under their own domain and generation only", async () => {
  const { names } = vectors;
  const message = new TextEncoder().encode(names.message);
  const publicKey = fromHex(names.signingPublic);
  const domains = ["request", "join", "event", "entry"] as const;
  for (const generation of GENERATIONS)
    for (const domain of domains) {
      const signature = fromHex(names.signatures[generation][domain]);
      const other = otherThan(generation);
      const elsewhere = domains.filter((name) => name !== domain);

      expect(await verifies(generation, domain, publicKey, message, signature)).toBe(true);
      expect(await verifies(other, domain, publicKey, message, signature)).toBe(false);

      for (const name of elsewhere)
        expect(await verifies(generation, name, publicKey, message, signature)).toBe(false);
    }
});

async function foundingUnder(generation: Generation) {
  const keys = await signingKeys();
  const box = await wrappingKeys();
  const card = { ...(await newCard()), signing: keys.publicKey, wrapping: box.publicKey };
  const recovery = (await core.recoveryKeys(generation, core.recoverySecret())).card;

  const key = epochKey(1);
  const signer = { kind: "device" as const, id: card.id, keys };
  const draft = { kind: "founding" as const, device: card, recovery, key };
  const wire = await signEntry(generation, signer, draft);
  return { wire, fingerprint: await rootFingerprint(wire), founder: card.id, keys, box, key };
}

async function crossWrap(generation: Generation, marker: Generation, box: core.WrappingKeys) {
  const recipient = core.randomId();
  const ephemeral = await seeded("X25519", fromHex("11".repeat(32)), false);
  const peer = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(box.publicKey),
    "X25519",
    false,
    [],
  );

  const shared = await crypto.subtle.deriveBits(
    { name: "X25519", public: peer },
    ephemeral.privateKey,
    256,
  );

  const salt = new Uint8Array([...ephemeral.publicKey, ...box.publicKey]);
  const aes = await hkdf(new Uint8Array(shared), NAMES[generation].labels.wrap, salt);
  const plaintext = bundlePlaintext([epochKey(1)]);
  const envelope = await sealWith(systemEntropy, marker, aes, 1, plaintext, `vault/1/${recipient}`);
  return { recipient, ephemeral: ephemeral.publicKey, envelope };
}

test("an envelope sealed under one generation does not open under the other", async () => {
  const key = new EpochKey(1, fromHex(vectors.names.secret));
  for (const generation of GENERATIONS)
    for (const purpose of ["events", "blobs", "labels"] as const) {
      const same = await subkey(generation, key, purpose);
      const other = await subkey(otherThan(generation), key, purpose);
      const sealed = await seal(same, new Uint8Array([7]), "ad");

      const marked = otherThan(generation);
      const crossed = await sealWith(systemEntropy, marked, same.key, 1, new Uint8Array([7]), "ad");

      expect(core.envelopeHeader(sealed).generation).toBe(generation);
      expect([...(await open(key, purpose, sealed, "ad"))]).toEqual([7]);
      expect(await refusal(() => open(key, purpose, crossed, "ad"))).toBe("envelope-unauthentic");
      expect(other.generation).toBe(marked);
    }
});

test("a signature made under one generation fails under the other in all four domains", async () => {
  const membership = await beforeRevocation();
  const keys = await founderOrMemberKeys(vectors.authorChain.signingPublic);
  const author = { id: parseId(vectors.chain.member), keys };
  const message = new TextEncoder().encode("one request");
  for (const generation of GENERATIONS) {
    const other = otherThan(generation);

    for (const domain of ["request", "join"] as const) {
      const signature = await core.sign(generation, domain, keys, message);

      expect(
        await refusal(() => core.verify(generation, domain, keys.publicKey, message, signature)),
      ).toBe("none");

      expect(
        await refusal(() => core.verify(other, domain, keys.publicKey, message, signature)),
      ).toBe("signature");
    }

    const {
      wire,
      fingerprint,
      founder,
      keys: foundingKeys,
      box,
      key,
    } = await foundingUnder(generation);

    const founded = await verifyChain([wire], { fingerprint });
    const [wrap] = founded.wraps.get(founder) ?? [];
    const bundle = await unwrapBundle(box, wrap!);

    expect(founded.entries[0]!.generation).toBe(generation);
    expect(bundle.map((epoch) => hex(epoch.secret))).toEqual([hex(key.secret)]);

    const crossed = await crossWrap(generation, other, box);
    expect(await refusal(() => unwrapBundle(box, crossed))).toBe("envelope-unauthentic");

    const unsigned = wire.slice(0, -core.LAYOUT.signature);
    unsigned[0] = other;
    const remarked = new Uint8Array([
      ...unsigned,
      ...(await signAs(generation, "entry", foundingKeys, unsigned)),
    ]);

    const moved = { fingerprint: await rootFingerprint(remarked) };
    expect(await refusal(() => verifyChain([remarked], moved))).toBe("entry-signature");
  }

  const { event } = await signEvent(
    1,
    author,
    "event-generation",
    authored[0]!.envelope,
    undefined,
  );

  const remarked = { ...event, envelope: new Uint8Array(event.envelope) };
  remarked.envelope[0] = 2;

  expect(await refusal(() => verifyEvent(membership, event))).toBe("none");
  expect(await refusal(() => verifyEvent(membership, remarked))).toBe("event-epoch");

  const { after } = await switched();
  const founder = parseId(vectors.chain.founder);
  const founderKeys = await founderOrMemberKeys(hex(after.devices.get(founder)!.signing));
  const epoch3 = await subkey(2, epochKey(3), "events");
  const envelope = await seal(epoch3, new Uint8Array([1]), "event-crossed");
  const body = new Uint8Array([
    ...new TextEncoder().encode(`event-crossed\n${founder}\n1\n${hex(NO_HASH)}\n`),
    ...envelope,
  ]);

  const crossed = {
    id: "event-crossed",
    author: founder,
    sequence: 1,
    previous: NO_HASH,
    envelope,
    signature: await signAs(1, "event", founderKeys, body),
  };

  expect(await refusal(() => verifyEvent(after, crossed))).toBe("event-signature");
});

test("a bundle unwraps under the generation its own marker names", async () => {
  const box = await wrappingKeys();
  const recipient = { id: core.randomId(), wrapping: box.publicKey };
  for (const generation of GENERATIONS) {
    const wrap = await core.wrapBundle(generation, recipient, [epochKey(1)]);
    const relabelled = { ...wrap, envelope: new Uint8Array(wrap.envelope) };
    relabelled.envelope[0] = otherThan(generation);

    expect(wrap.envelope[0]).toBe(generation);
    expect((await unwrapBundle(box, wrap)).map((key) => key.epoch)).toEqual([1]);
    expect(await refusal(() => unwrapBundle(box, relabelled))).toBe("envelope-unauthentic");
  }
});

test("the lease key and the recovery keys differ between generations from one input", async () => {
  const secret = fromHex(vectors.names.secret);
  const key = new EpochKey(1, secret);
  const leases = await Promise.all(
    GENERATIONS.map(async (generation) =>
      core.leaseKey(await subkey(generation, key, "leases"), "Skills", "620"),
    ),
  );

  const recovery = await Promise.all(
    GENERATIONS.map((generation) => core.recoveryKeys(generation, secret)),
  );

  const [first, second] = recovery;
  expect(leases[0]).not.toBe(leases[1]);
  expect(hex(first!.signing.publicKey)).not.toBe(hex(second!.signing.publicKey));
  expect(hex(first!.wrapping.publicKey)).not.toBe(hex(second!.wrapping.publicKey));
});

test("a writer called without its generation, or a reader called with one, does not compile", async () => {
  const key = epochKey(1);
  const keys = await signingKeys();
  const box = await wrappingKeys();
  const { membership, signer } = await founderSigner();

  const message = new Uint8Array();
  const recipient = { id: core.randomId(), wrapping: box.publicKey };
  const draft = {
    kind: "founding" as const,
    device: await newCard(),
    recovery: { signing: keys.publicKey, wrapping: box.publicKey, generation: 1 as const },
    key,
  };

  const omitted = [
    // @ts-expect-error
    () => subkey(key, "events"),
    // @ts-expect-error
    () => core.wrapBundle(recipient, [key]),
    // @ts-expect-error
    () => core.recoveryKeys(new Uint8Array(32)),
    // @ts-expect-error
    () => core.sign("request", keys, message),
    // @ts-expect-error
    () => core.verify("request", keys.publicKey, message, message),
    // @ts-expect-error
    () => signEntry(signer, draft),
    // @ts-expect-error
    () => signEntry(signer, { kind: "epoch", key: epochKey(3) }, membership),
    // @ts-expect-error
    () => signEvent(signer, "event", message, undefined),
  ];

  const wrap = { recipient: recipient.id, ephemeral: message, envelope: message };
  const named = [
    // @ts-expect-error
    () => unwrapBundle(1, box, wrap),
    // @ts-expect-error
    () => open(1, key, "events", message, "ad"),
    // @ts-expect-error
    () => verifyEvent(1, membership, authored[0]!),
    // @ts-expect-error
    () => verifyChain(1, [], vault()),
  ];

  expect([omitted.length, named.length]).toEqual([8, 4]);
});

const second = vectors.generation2;
async function secondFounder() {
  const keys = await seeded("Ed25519", fromHex(second.entropy[0]!), false);
  const membership = await verifyChain([fromHex(second.entry)], {
    fingerprint: fromHex(second.fingerprint),
  });

  return { membership, signer: { kind: "device" as const, id: parseId(second.founder), keys } };
}

test("the generation 2 vectors carry marker 2 and read back without a caller naming it", async () => {
  const { membership } = await secondFounder();
  const key = new EpochKey(1, fromHex(second.epochSecret));
  const envelope = fromHex(second.envelope.envelope);
  const event = eventFrom(second.event as (typeof vectors.authorChain.events)[number]);
  const label = fromHex(second.label);

  expect([envelope[0], event.envelope[0], fromHex(second.entry)[0], label[0]]).toEqual([
    2, 2, 2, 2,
  ]);

  expect(membership.entries[0]!.generation).toBe(2);
  expect(membership.generations).toEqual(new Map([[1, 2]]));

  const plaintext = await open(key, "events", envelope, second.envelope.associated);
  expect(new TextDecoder().decode(plaintext)).toBe(second.envelope.plaintext);

  expect(await refusal(() => verifyEvent(membership, event))).toBe("none");
  expect(hex(await eventHash(event))).toBe(second.hash);

  const opened = await open(key, "labels", label, second.founder);
  expect(new TextDecoder().decode(opened)).toBe("MacBook");
});

async function resigned(
  wire: Uint8Array,
  part: Uint8Array,
  marker: number,
  keys: core.SigningKeys,
): Promise<Uint8Array> {
  const unsigned = wire.slice(0, -core.LAYOUT.signature);
  const at = hex(unsigned).indexOf(hex(part)) / 2;
  if (at < 1) throw new Error("the entry does not hold that part");

  unsigned[at] = marker;
  const signature = await signAs(unsigned[0] as Generation, "entry", keys, unsigned);
  return new Uint8Array([...unsigned, ...signature]);
}

async function switched() {
  const { membership, signer } = await founderSigner();
  const epoch3 = epochKey(3);
  const entry = await signEntry(2, signer, { kind: "epoch", key: epoch3 }, membership);

  const wires = [...chainWires(), entry];
  const after = await verifyChain(wires, membership.checkpoint);
  return { before: membership, after, signer, wires, epoch3, entry };
}

test("a chain verifies from marker 1 entries into marker 2 ones, and never back", async () => {
  const { before, after, signer, wires, epoch3 } = await switched();
  const keys = [epochKey(1), epochKey(2), epoch3];
  const card = await newCard();
  const join = { kind: "device" as const, device: card, invite: core.randomId(), keys };

  const device = await signEntry(2, signer, join, after);
  const final = await verifyChain([...wires, device], vault());

  expect(final.entries.map((entry) => entry.generation)).toEqual([1, 1, 1, 2, 2]);
  expect(final.generations).toEqual(
    new Map([
      [1, 1],
      [2, 1],
      [3, 2],
    ]),
  );

  expect(final.devices.get(card.id)?.joined.epoch).toBe(3);

  const pretended = { ...after, generations: new Map([...after.generations, [3, 1 as const]]) };
  const back = await signEntry(1, signer, { kind: "epoch", key: epochKey(4) }, pretended);
  const lateJoin = { ...join, device: await newCard(), invite: core.randomId() };
  const lateDevice = await signEntry(1, signer, lateJoin, pretended);

  expect([back[0], lateDevice[0]]).toEqual([1, 1]);
  expect(await refusal(() => verifyChain([...wires, back], vault()))).toBe("entry-rule");
  expect(await refusal(() => verifyChain([...wires, lateDevice], vault()))).toBe("entry-rule");

  const early = { ...lateJoin, device: await newCard(), keys: keys.slice(0, 2) };
  const earlyDevice = await signEntry(2, signer, early, {
    ...before,
    generations: new Map([...before.generations, [2, 2 as const]]),
  });

  expect(await refusal(() => verifyChain([...chainWires(), earlyDevice], vault()))).toBe(
    "entry-rule",
  );

  expect(await refusal(() => signEntry(1, signer, lateJoin, after))).toBe("entry-rule");
});

test("an entry holding a wrap or a sealed label of the other marker breaks a membership rule", async () => {
  const { after, signer, epoch3, entry, wires } = await switched();
  const switching = after.entries.at(-1)!.change;
  if (switching.kind !== "epoch") throw new Error("the switch is an epoch entry");

  const mixedWrap = await resigned(entry, switching.wraps[0]!.envelope, 1, signer.keys);
  const chained = [...wires.slice(0, -1), mixedWrap];
  expect(await refusal(() => verifyChain(chained, vault()))).toBe("entry-rule");

  const keys = [epochKey(1), epochKey(2), epoch3];
  const labelUnder = async (generation: Generation, key: EpochKey, device: core.Id) =>
    seal(await subkey(generation, key, "labels"), new TextEncoder().encode("Mac mini"), device);

  const card = await newCard();
  const oldLabel = { ...card, label: await labelUnder(1, epoch3, card.id) };
  const pastEpoch = { ...card, label: await labelUnder(2, keys[0]!, card.id) };
  const ownLabel = { ...card, label: await labelUnder(2, epoch3, card.id) };
  const draft = (device: core.DeviceCard) => ({
    kind: "device" as const,
    device,
    invite: core.randomId(),
    keys,
  });

  expect(await refusal(() => signEntry(2, signer, draft(oldLabel), after))).toBe("entry-rule");
  expect(await refusal(() => signEntry(2, signer, draft(pastEpoch), after))).toBe("entry-rule");
  expect(await refusal(() => signEntry(2, signer, draft(ownLabel), after))).toBe("none");
});

test("an event is read under the generation of the epoch its envelope names", async () => {
  const { after } = await switched();
  const keys = await founderOrMemberKeys(
    hex(after.devices.get(parseId(vectors.chain.founder))!.signing),
  );

  const author = { id: parseId(vectors.chain.founder), keys };

  const sealedAt = async (generation: Generation, epoch: number) =>
    seal(await subkey(generation, epochKey(epoch), "events"), new Uint8Array([1]), "event-run");

  const first = await signEvent(1, author, "event-run", await sealedAt(1, 2), undefined);
  const next = await signEvent(2, author, "event-run-2", await sealedAt(2, 3), first.tail);
  const behind = await signEvent(1, author, "event-run-3", await sealedAt(1, 3), next.tail);
  const ahead = await signEvent(2, author, "event-run-4", await sealedAt(2, 2), next.tail);

  expect(await refusal(() => verifyEvent(after, first.event))).toBe("none");
  expect(await refusal(() => verifyEvent(after, next.event))).toBe("none");
  expect(await refusal(() => verifyEvent(after, behind.event))).toBe("event-epoch");
  expect(await refusal(() => verifyEvent(after, ahead.event))).toBe("event-epoch");
});

test("a recovery code derives the keys its vault's current recovery card records", async () => {
  const code = await encodeRecovery(fromHex(second.recoverySecret), fromHex(second.fingerprint));
  const decoded = await decodeRecovery(code);
  const { membership: founded } = await secondFounder();
  const atFounding = await core.recoveryKeysOf(founded, decoded.secret);

  expect(code.split("-")).toHaveLength(core.RECOVERY.groups);
  expect(founded.recovery.generation).toBe(2);
  expect(hex(atFounding.signing.publicKey)).toBe(hex(founded.recovery.signing));
  expect(hex(atFounding.wrapping.publicKey)).toBe(hex(founded.recovery.wrapping));

  const { after, signer, wires } = await switched();
  const firstSecret = fromHex(vectors.chain.entropy[3]!);
  const unrotated = await core.recoveryKeysOf(after, firstSecret);

  expect(after.recovery.generation).toBe(1);
  expect(hex(unrotated.signing.publicKey)).toBe(hex(after.recovery.signing));

  const secret = core.recoverySecret();
  const card = await core.recoveryKeys(2, secret);
  const rotation = {
    kind: "recovery" as const,
    recovery: card.card,
    keys: [epochKey(1), epochKey(2), epochKey(3), epochKey(4)],
  };

  const rotated = await signEntry(2, signer, rotation, after);
  const current = await verifyChain([...wires, rotated], vault());
  const derived = await core.recoveryKeysOf(current, secret);

  expect(current.recovery.generation).toBe(2);
  expect(hex(derived.signing.publicKey)).toBe(hex(current.recovery.signing));
  expect(hex(derived.wrapping.publicKey)).toBe(hex(current.recovery.wrapping));
});

test("refuses an envelope with marker 3 and an entry with layout 3", async () => {
  const envelope = fromHex(second.envelope.envelope);
  envelope[0] = 3;
  const entry = fromHex(second.entry);
  entry[0] = 3;

  const key = new EpochKey(1, fromHex(second.epochSecret));
  const fingerprint = await rootFingerprint(entry);

  expect(await refusal(() => open(key, "events", envelope, "event-0001"))).toBe("envelope-version");

  expect(await refusal(() => verifyChain([entry], { fingerprint }))).toBe("malformed");
});

test("a writer refuses a recovery card or an envelope of another generation than it writes", async () => {
  const { after, signer } = await switched();
  const card = (await core.recoveryKeys(1, core.recoverySecret())).card;
  const rotation = {
    kind: "recovery" as const,
    recovery: card,
    keys: [epochKey(1), epochKey(2), epochKey(3), epochKey(4)],
  };

  const author = { id: signer.id, keys: signer.keys };
  const envelope = await seal(await subkey(2, epochKey(3), "events"), new Uint8Array(), "event");

  expect(signEntry(2, signer, rotation, after)).rejects.toThrow(TypeError);
  expect(signEvent(1, author, "event", envelope, undefined)).rejects.toThrow(TypeError);
});

test("only a generation 1 label may name an epoch the chain has not started", async () => {
  const { membership, signer } = await founderSigner();
  const labelAt = async (generation: Generation, id: core.Id) =>
    seal(await subkey(generation, epochKey(3), "labels"), new TextEncoder().encode("Mac"), id);

  const card = await newCard();
  const draft = (label: core.Bytes) => ({
    kind: "device" as const,
    device: { ...card, label },
    invite: core.randomId(),
    keys: [epochKey(1), epochKey(2)],
  });

  const accepted = await signEntry(1, signer, draft(await labelAt(1, card.id)), membership);
  const replayed = await verifyChain([...chainWires(), accepted], vault());

  expect(replayed.devices.has(card.id)).toBe(true);
  const crossed = draft(await labelAt(2, card.id));
  expect(await refusal(() => signEntry(1, signer, crossed, membership))).toBe("entry-rule");
  const { membership: founded, signer: founder } = await secondFounder();
  const later = await newCard();
  const ahead = {
    kind: "device" as const,
    device: { ...later, label: await labelAt(2, later.id) },
    invite: core.randomId(),
    keys: [epochKey(1)],
  };

  expect(await refusal(() => signEntry(2, founder, ahead, founded))).toBe("entry-rule");
});
