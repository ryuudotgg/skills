import { expect, test } from "bun:test";
import * as core from "@renga/core";
import {
  CryptoRefusal,
  EpochKey,
  NAMES,
  canonicalRequest,
  eventHash,
  decodeInvite,
  decodeRecovery,
  encodeRecovery,
  epochKey,
  exportPrivate,
  importSigning,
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
  verifyJoin,
  wrappingKeys,
  type AuthoredEvent,
  type Generation,
  type Membership,
  type RefusalReason,
} from "@renga/core";
import { NO_HASH } from "../src/crypto/authored.ts";
import { fromHex, hex, systemEntropy } from "../src/crypto/bytes.ts";
import { sealWith } from "../src/crypto/envelope.ts";
import { seeded, unwrapBundle, verifies, wrapBundleWith } from "../src/crypto/keys.ts";
import vectors from "../src/crypto/vectors.json";
import { deriveVectors, replaying } from "./crypto-vectors.ts";

const recorded: Record<string, readonly string[]> = {
  names: vectors.names.entropy,
  envelope: vectors.envelope.entropy,
  subkeys: vectors.subkeys.entropy,
  wrap: vectors.wrap.entropy,
  recovery: vectors.recovery.entropy,
  invite: vectors.invite.entropy,
  join: vectors.join.entropy,
  request: vectors.request.entropy,
  chain: vectors.chain.entropy,
};

const sources = (name: string) => replaying(recorded[name] ?? []);

async function refusal(run: () => unknown): Promise<RefusalReason | "none"> {
  try {
    await run();
    return "none";
  } catch (error) {
    if (error instanceof CryptoRefusal) return error.reason;
    throw error;
  }
}

function eventFrom(fields: (typeof vectors.authorChain.events)[number]): AuthoredEvent {
  return {
    id: fields.id,
    author: parseId(fields.author),
    sequence: fields.sequence,
    previous: fromHex(fields.previous),
    envelope: fromHex(fields.envelope),
    signature: fromHex(fields.signature),
  };
}

function chainWires(): Uint8Array<ArrayBuffer>[] {
  return vectors.chain.entries.map(fromHex);
}

const vault = () => ({ fingerprint: fromHex(vectors.chain.fingerprint) });
async function chainMembership(entries = vectors.chain.entries.length): Promise<Membership> {
  return verifyChain(1, chainWires().slice(0, entries), vault());
}

const authored = vectors.authorChain.events.map(eventFrom);

async function founderOrMemberKeys(publicHex: string) {
  const seeds = vectors.chain.entropy.filter((chunk) => chunk.length === 64);
  for (const seed of seeds) {
    const pair = await seeded("Ed25519", fromHex(seed), false);
    if (hex(pair.publicKey) === publicHex) return pair;
  }

  throw new Error("no chain seed signs with that public key");
}

async function founderSigner() {
  const membership = await chainMembership();
  const id = parseId(vectors.chain.founder);
  const keys = await founderOrMemberKeys(hex(membership.devices.get(id)!.signing));
  return { membership, signer: { kind: "device" as const, id, keys } };
}

async function newCard(): Promise<core.DeviceCard> {
  return {
    id: core.randomId(),
    signing: (await signingKeys()).publicKey,
    wrapping: (await wrappingKeys()).publicKey,
    label: new Uint8Array(),
  };
}

test("vectors.json re derives byte for byte from the entropy each vector records", async () => {
  const derived = await deriveVectors((name) => sources(name));
  expect(JSON.parse(JSON.stringify(derived))).toEqual(vectors);
});

test("the envelope vector opens to its plaintext and is exactly 31 bytes longer", async () => {
  const { envelope } = vectors;
  const key = await subkey(1, new EpochKey(envelope.epoch, fromHex(envelope.secret)), "events");
  const plaintext = await open(key, fromHex(envelope.envelope), envelope.associated);

  expect(new TextDecoder().decode(plaintext)).toBe(envelope.plaintext);
  expect(fromHex(envelope.envelope).length - plaintext.length).toBe(31);
  expect(envelope.envelope.slice(6, 30)).toBe(envelope.nonce);
});

async function openRaw(raw: string, sealed: Uint8Array, associated: string) {
  const aes = await crypto.subtle.importKey("raw", fromHex(raw), "AES-GCM", false, ["decrypt"]);
  const { header, nonce } = core.ENVELOPE;
  const opened = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: sealed.slice(header, header + nonce),
      additionalData: new Uint8Array([
        ...sealed.slice(0, header),
        ...new TextEncoder().encode(associated),
      ]),
    },
    aes,
    sealed.slice(header + nonce),
  );

  return [...new Uint8Array(opened)];
}

async function opensUnder(raw: string, key: core.Subkey<core.SealPurpose>) {
  return openRaw(raw, await seal(key, new Uint8Array([1, 2, 3]), "ad"), "ad");
}

test("each subkey label derives the HKDF output its vector records", async () => {
  const { subkeys } = vectors;
  const secret = new EpochKey(1, fromHex(subkeys.secret));
  for (const purpose of ["events", "blobs", "labels"] as const)
    expect(await opensUnder(subkeys[purpose], await subkey(1, secret, purpose))).toEqual([1, 2, 3]);

  const leaseRaw = await crypto.subtle.importKey(
    "raw",
    fromHex(subkeys.leases),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const lease = await crypto.subtle.sign("HMAC", leaseRaw, new TextEncoder().encode("Skills/229"));

  expect(hex(new Uint8Array(lease))).toBe(subkeys.lease.key);
  expect(new Set([subkeys.events, subkeys.blobs, subkeys.labels, subkeys.leases]).size).toBe(4);
});

test("the wrap vector unwraps to its epoch keys for the recipient only", async () => {
  const { wrap } = vectors;
  const recipient = await seeded("X25519", fromHex(wrap.wrappingSeed), false);
  const bundle = {
    recipient: parseId(wrap.recipient),
    ephemeral: fromHex(wrap.ephemeral),
    envelope: fromHex(wrap.envelope),
  };

  const keys = await unwrapBundle(1, recipient, bundle);
  const stranger = await wrappingKeys();

  expect(hex(recipient.publicKey)).toBe(wrap.wrappingPublic);
  expect(keys.map((key) => ({ epoch: key.epoch, secret: hex(key.secret) }))).toEqual(wrap.keys);
  expect(await refusal(() => unwrapBundle(1, stranger, bundle))).toBe("envelope-unauthentic");
});

test("the recovery vector decodes typed from paper and names its vault", async () => {
  const { recovery } = vectors;
  const typed = recovery.code
    .toLowerCase()
    .replace(/0/g, "o")
    .replace(/1/g, "l")
    .replace(/-/g, " ");

  const decoded = await decodeRecovery(typed);
  const keys = await core.recoveryKeys(1, decoded.secret);

  expect(hex(decoded.secret)).toBe(recovery.secret);
  expect(hex(decoded.fingerprint)).toBe(recovery.fingerprint);

  expect(recovery.code.split("-")).toHaveLength(20);
  expect(recovery.checksum).toMatch(/^[0-9a-f]{4}$/);
  expect(await encodeRecovery(decoded.secret, decoded.fingerprint)).toBe(recovery.code);

  expect(hex(keys.signing.publicKey)).toBe(recovery.signingPublic);
  expect(hex(keys.wrapping.publicKey)).toBe(recovery.wrappingPublic);
});

test("the invite vector decodes to its checkpoint, id, expiry, secret and label", async () => {
  const { invite } = vectors;
  const decoded = await decodeInvite(invite.text.toLowerCase());

  expect(hex(decoded.checkpoint.fingerprint)).toBe(invite.checkpoint.fingerprint);
  expect(hex(decoded.checkpoint.head)).toBe(invite.checkpoint.head);
  expect([decoded.checkpoint.length, decoded.checkpoint.epoch]).toEqual([
    invite.checkpoint.length,
    invite.checkpoint.epoch,
  ]);

  expect([decoded.id, decoded.expires, decoded.label]).toEqual([
    parseId(invite.id),
    invite.expires,
    invite.label,
  ]);

  expect(hex(decoded.secret)).toBe(invite.secret);
});

function joinRequest() {
  const { join } = vectors;
  return {
    invite: parseId(join.invite),
    device: parseId(join.device),
    signing: fromHex(join.signing),
    wrapping: fromHex(join.wrapping),
    nonce: parseId(join.nonce),
  };
}

test("the join vector's MAC verifies for its invite before expiry", async () => {
  const invite = await decodeInvite(vectors.invite.text);

  expect(hex(core.canonicalJoin(joinRequest()))).toBe(vectors.join.canonical);
  expect(
    await refusal(() =>
      verifyJoin(invite, joinRequest(), fromHex(vectors.join.mac), invite.expires),
    ),
  ).toBe("none");

  expect(
    await refusal(() =>
      verifyJoin(invite, joinRequest(), fromHex(vectors.join.mac), invite.expires + 1),
    ),
  ).toBe("invite-expired");
});

test("the request vector's canonical form signs under the request domain only", async () => {
  const { request } = vectors;
  const canonical = await canonicalRequest({
    method: "POST",
    path: request.path,
    body: new TextEncoder().encode(request.body),
    time: request.time,
    device: parseId(request.device),
    incarnation: parseId(request.incarnation),
  });

  const signature = fromHex(request.signature);
  const publicKey = fromHex(request.signingPublic);

  expect(new TextDecoder().decode(canonical)).toBe(request.canonical);
  expect(await refusal(() => core.verify(1, "request", publicKey, canonical, signature))).toBe(
    "none",
  );

  expect(await refusal(() => core.verify(1, "join", publicKey, canonical, signature))).toBe(
    "signature",
  );
});

test("the three entry chain verifies to its head with the member revoked at its cutoff", async () => {
  const membership = await chainMembership();
  const member = membership.devices.get(parseId(vectors.chain.member));

  expect(hex(membership.checkpoint.head)).toBe(vectors.chain.head);
  expect([membership.checkpoint.length, membership.checkpoint.epoch]).toEqual([3, 2]);

  expect(member?.revoked?.cutoff.sequence).toBe(vectors.chain.cutoff.sequence);
  expect(hex(member?.revoked?.cutoff.hash ?? new Uint8Array())).toBe(vectors.chain.cutoff.hash);

  expect(membership.wraps.get(parseId(vectors.chain.member))).toHaveLength(1);
  expect(membership.wraps.get(parseId(vectors.chain.founder))).toHaveLength(2);
});

const beforeRevocation = () => chainMembership(2);

test("the three event author chain folds while its author is a member", async () => {
  const membership = await beforeRevocation();

  for (const [index, event] of authored.entries()) {
    expect(await refusal(() => verifyEvent(1, membership, event))).toBe("none");
    expect(hex(await eventHash(event))).toBe(vectors.authorChain.hashes[index]!);
  }
});

test("a revoked author's events are held, and only the committed run folds", async () => {
  const membership = await chainMembership();
  expect(await refusal(() => verifyEvent(1, membership, authored[1]!))).toBe("none");
  expect(await refusal(() => verifyEvent(1, membership, authored[0]!))).toBe("none");
});

test("refuses changed associated data", async () => {
  const { envelope } = vectors;
  const key = await subkey(1, new EpochKey(envelope.epoch, fromHex(envelope.secret)), "events");
  expect(await refusal(() => open(key, fromHex(envelope.envelope), "event-0002"))).toBe(
    "envelope-unauthentic",
  );
});

test("refuses version byte 2", async () => {
  const { envelope } = vectors;
  const key = await subkey(1, new EpochKey(envelope.epoch, fromHex(envelope.secret)), "events");
  const changed = fromHex(envelope.envelope);
  changed[0] = 2;

  expect(await refusal(() => open(key, changed, envelope.associated))).toBe("envelope-version");
});

test("refuses a truncated envelope", async () => {
  const { envelope } = vectors;
  const key = await subkey(1, new EpochKey(envelope.epoch, fromHex(envelope.secret)), "events");
  const bytes = fromHex(envelope.envelope);

  expect(await refusal(() => open(key, bytes.slice(0, 30), envelope.associated))).toBe(
    "envelope-truncated",
  );

  expect(await refusal(() => open(key, bytes.slice(0, -1), envelope.associated))).toBe(
    "envelope-unauthentic",
  );
});

test("refuses epoch 65536", async () => {
  const key = await subkey(1, epochKey(1), "events");

  expect(await refusal(() => epochKey(65536))).toBe("epoch-range");
  expect(await refusal(() => sealWith(systemEntropy, key.key, 65536, new Uint8Array(), "ad"))).toBe(
    "epoch-range",
  );

  expect(await refusal(() => epochKey(65535))).toBe("none");
});

test("refuses a recovery code with one changed character", async () => {
  const { code } = vectors.recovery;
  const swap = code[0] === "Z" ? "Y" : "Z";
  expect(await refusal(() => decodeRecovery(swap + code.slice(1)))).toBe("checksum");
});

test("refuses an entry signed by a non member", async () => {
  const membership = await chainMembership();
  const outsider = { kind: "device" as const, id: core.randomId(), keys: await signingKeys() };
  const draft = { kind: "epoch" as const, key: epochKey(3) };

  expect(await refusal(() => signEntry(1, outsider, draft, membership))).toBe("entry-signer");
});

test("refuses a chain that does not extend the checkpoint head", async () => {
  const entries = vectors.chain.entries.map(fromHex);
  const checkpoint = {
    fingerprint: fromHex(vectors.chain.fingerprint),
    head: fromHex(vectors.authorChain.hashes[0]!),
    length: 2,
    epoch: 1,
  };

  expect(await refusal(() => verifyChain(1, entries, checkpoint))).toBe("chain-fork");
  expect(
    await refusal(() => verifyChain(1, entries.slice(0, 1), { ...checkpoint, length: 2 })),
  ).toBe("chain-fork");
});

test("refuses a chain whose founding entry differs from the fingerprint", async () => {
  const entries = vectors.chain.entries.map(fromHex);
  const other = fromHex(vectors.invite.checkpoint.fingerprint);

  expect(await refusal(() => verifyChain(1, entries, { fingerprint: other }))).toBe("chain-root");
  expect(hex(await rootFingerprint(entries[0]!))).toBe(vectors.chain.fingerprint);
});

test("refuses a join request with a wrong MAC", async () => {
  const invite = await decodeInvite(vectors.invite.text);
  const mac = fromHex(vectors.join.mac);
  mac[0] = (mac[0] ?? 0) ^ 1;
  const changed = { ...joinRequest(), nonce: core.randomId() };

  expect(await refusal(() => verifyJoin(invite, joinRequest(), mac, 0))).toBe("join-mac");
  expect(await refusal(() => verifyJoin(invite, changed, fromHex(vectors.join.mac), 0))).toBe(
    "join-mac",
  );
});

test("refuses an event signature over a changed ciphertext", async () => {
  const membership = await chainMembership();
  const envelope = new Uint8Array(authored[0]!.envelope);
  envelope[20] = (envelope[20] ?? 0) ^ 1;

  expect(await refusal(() => verifyEvent(1, membership, { ...authored[0]!, envelope }))).toBe(
    "event-signature",
  );
});

test("the header rule ties a zero previous hash to sequence 1 alone", async () => {
  const membership = await beforeRevocation();
  const keys = await founderOrMemberKeys(vectors.authorChain.signingPublic);
  const author = { id: parseId(vectors.chain.member), keys };

  const { envelope } = authored[0]!;
  const zero = await signEvent(1, author, "event-zero", envelope, { sequence: 1, hash: NO_HASH });
  const linked = { sequence: 0, hash: fromHex(vectors.authorChain.hashes[0]!) };
  const first = await signEvent(1, author, "event-first", envelope, linked);

  for (const event of authored)
    expect(await refusal(() => verifyEvent(1, membership, event))).toBe("none");

  expect([zero.event.sequence, first.event.sequence]).toEqual([2, 1]);
  expect(await refusal(() => verifyEvent(1, membership, zero.event))).toBe("event-chain");
  expect(await refusal(() => verifyEvent(1, membership, first.event))).toBe("event-chain");
});

test("refuses a revoked author's event past the committed hash", async () => {
  const membership = await chainMembership();
  const keys = await founderOrMemberKeys(vectors.authorChain.signingPublic);
  const author = { id: parseId(vectors.chain.member), keys };
  const tail = { sequence: 1, hash: fromHex(vectors.authorChain.hashes[0]!) };
  const rival = await signEvent(1, author, "event-rival", authored[1]!.envelope, tail);

  expect(await refusal(() => verifyEvent(1, membership, authored[2]!))).toBe("event-cutoff");
  expect(await refusal(() => verifyEvent(1, membership, rival.event))).toBe("event-cutoff");
});

test("a forged run below a revoked author's cutoff is left out of the committed run", async () => {
  const membership = await chainMembership();
  const author = parseId(vectors.chain.member);
  const keys = await founderOrMemberKeys(vectors.authorChain.signingPublic);
  const forged = await signEvent(
    1,
    { id: author, keys },
    authored[0]!.id,
    authored[2]!.envelope,
    undefined,
  );

  expect(await refusal(() => verifyEvent(1, membership, forged.event))).toBe("none");
});

test("the authored hash is SHA-256 over newline ended id, author, sequence and previous, then the envelope", async () => {
  const event = authored[1]!;
  const head = `${event.id}\n${event.author}\n${event.sequence}\n${hex(event.previous)}\n`;
  const input = new Uint8Array([...new TextEncoder().encode(head), ...event.envelope]);
  const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", input));

  expect(hex(await eventHash(event))).toBe(hex(expected));
  expect(hex(expected)).toBe(vectors.authorChain.hashes[1]!);
});

test("a device or recovery bundle missing an earlier epoch breaks a membership rule", async () => {
  const { membership, signer } = await founderSigner();
  const device = {
    kind: "device" as const,
    device: await newCard(),
    invite: core.randomId(),
    keys: [epochKey(2)],
  };

  const recoveryCard = {
    signing: (await signingKeys()).publicKey,
    wrapping: (await wrappingKeys()).publicKey,
  };

  const recovery = { kind: "recovery" as const, recovery: recoveryCard, keys: [epochKey(3)] };

  expect(await refusal(() => signEntry(1, signer, device, membership))).toBe("entry-rule");
  expect(await refusal(() => signEntry(1, signer, recovery, membership))).toBe("entry-rule");
  expect(
    await refusal(() =>
      signEntry(
        1,
        signer,
        { ...recovery, keys: [epochKey(1), epochKey(2), epochKey(3)] },
        membership,
      ),
    ),
  ).toBe("none");
});

test("a full bundle of two thousand epochs wraps past 64 KiB and unwraps whole", async () => {
  const box = await wrappingKeys();
  const keys = Array.from({ length: 2000 }, (_, index) => epochKey(index + 1));
  const wrap = await core.wrapBundle(1, { id: core.randomId(), wrapping: box.publicKey }, keys);

  expect(wrap.envelope.length).toBeGreaterThan(65535);
  expect((await unwrapBundle(1, box, wrap)).map((key) => key.epoch)).toEqual(
    keys.map((key) => key.epoch),
  );
});

test("ten thousand seals under one key never repeat a nonce", async () => {
  const key = await subkey(1, epochKey(1), "events");
  const nonces = new Set<string>();
  for (let index = 0; index < 10_000; index++)
    nonces.add(hex((await seal(key, new Uint8Array(), "ad")).slice(3, 15)));

  expect(nonces.size).toBe(10_000);
}, 30_000);

test("secrets never reach JSON, inspection or a spread", async () => {
  const key = epochKey(1);
  const invite = await decodeInvite(vectors.invite.text);
  const secretHex = [hex(key.secret), vectors.invite.secret];
  const shown = [
    JSON.stringify(key),
    JSON.stringify(invite),
    Bun.inspect(key),
    Bun.inspect(invite),
    JSON.stringify({ ...invite }),
  ];

  for (const text of shown) for (const secret of secretHex) expect(text).not.toContain(secret);
  expect(shown.join("")).not.toMatch(/"secret"/);
});

test("private keys leave only as pkcs8 through exportPrivate", async () => {
  const keys = await signingKeys();
  const pkcs8 = exportPrivate(keys);
  const again = await importSigning(pkcs8);

  expect(pkcs8).toHaveLength(48);
  expect(hex(again.publicKey)).toBe(hex(keys.publicKey));
  expect(keys.privateKey.extractable).toBe(false);
  expect(
    await refusal(() => crypto.subtle.exportKey("jwk", keys.privateKey)).catch(() => "thrown"),
  ).toBe("thrown");
});

test("the lease subkey derives from the founding epoch only", async () => {
  expect(await refusal(() => subkey(1, epochKey(2), "leases"))).toBe("epoch-mismatch");
});

test("a device card reusing an earlier device's key breaks a membership rule", async () => {
  const { membership, signer } = await founderSigner();
  const founder = membership.devices.get(signer.id)!;
  const card = { ...(await newCard()), signing: founder.signing };

  const draft = {
    kind: "device" as const,
    device: card,
    invite: core.randomId(),
    keys: [epochKey(1), epochKey(2)],
  };

  const freshCard = { ...card, signing: (await signingKeys()).publicKey };

  expect(hex(signer.keys.publicKey)).toBe(hex(founder.signing));
  expect(await refusal(() => signEntry(1, signer, draft, membership))).toBe("entry-rule");
  expect(
    await refusal(() => signEntry(1, signer, { ...draft, device: freshCard }, membership)),
  ).toBe("none");
});

test("a revoked device can sign no entry", async () => {
  const membership = await chainMembership();
  const keys = await founderOrMemberKeys(vectors.authorChain.signingPublic);
  const signer = { kind: "device" as const, id: parseId(vectors.chain.member), keys };

  expect(
    await refusal(() => signEntry(1, signer, { kind: "epoch", key: epochKey(3) }, membership)),
  ).toBe("entry-signer");
});

test("verifyChain refuses a hub that reorders, tampers with or misdates entries", async () => {
  const [founding, enrolment, revocation] = chainWires();
  const tampered = new Uint8Array(revocation!);
  tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;

  const head = fromHex(vectors.chain.head);
  const misdated = { ...vault(), head, length: 3, epoch: 9 };

  expect(await refusal(() => verifyChain(1, [founding!, revocation!], vault()))).toBe("chain-link");
  expect(await refusal(() => verifyChain(1, [founding!, enrolment!, tampered], vault()))).toBe(
    "entry-signature",
  );

  expect(await refusal(() => verifyChain(1, chainWires(), misdated))).toBe("chain-fork");
  expect(await refusal(() => verifyChain(1, chainWires(), { ...misdated, epoch: 2 }))).toBe("none");
});

test("an epoch entry and a recovery enrolment extend the chain", async () => {
  const { membership, signer } = await founderSigner();
  const epoch = await signEntry(1, signer, { kind: "epoch", key: epochKey(3) }, membership);
  const afterEpoch = await verifyChain(1, [...chainWires(), epoch], membership.checkpoint);
  const recovery = await core.recoveryKeys(1, fromHex(vectors.chain.entropy[3]!));
  const recoverySigner = { kind: "recovery" as const, keys: recovery.signing };
  const draft = {
    kind: "device" as const,
    device: await newCard(),
    invite: null,
    keys: [epochKey(1), epochKey(2), epochKey(3)],
  };

  const enrolment = await signEntry(1, recoverySigner, draft, afterEpoch);
  const final = await verifyChain(1, [...chainWires(), epoch, enrolment], afterEpoch.checkpoint);

  expect(hex(recovery.signing.publicKey)).toBe(hex(membership.recovery.signing));
  expect([final.checkpoint.length, final.checkpoint.epoch]).toEqual([5, 3]);
  expect(final.devices.get(draft.device.id)?.joined.epoch).toBe(3);
});

test("an invite enrols once, and the recovery identity enrols only without one", async () => {
  const { membership, signer } = await founderSigner();
  const used = membership.entries[1]!.change;
  if (used.kind !== "device" || used.invite === null) throw new Error("entry 1 enrols by invite");

  const keys = [epochKey(1), epochKey(2)];
  const reuse = { kind: "device" as const, device: await newCard(), invite: used.invite, keys };
  const recovery = await core.recoveryKeys(1, fromHex(vectors.chain.entropy[3]!));
  const recoverySigner = { kind: "recovery" as const, keys: recovery.signing };
  const withInvite = { ...reuse, device: await newCard(), invite: core.randomId() };

  expect(await refusal(() => signEntry(1, signer, reuse, membership))).toBe("entry-rule");
  expect(await refusal(() => signEntry(1, recoverySigner, withInvite, membership))).toBe(
    "entry-signer",
  );

  expect(await refusal(() => signEntry(1, signer, { ...withInvite }, membership))).toBe("none");
});

test("verifyJoin refuses to judge expiry against a time that is not a number", async () => {
  const invite = await decodeInvite(vectors.invite.text);
  const run = () => verifyJoin(invite, joinRequest(), fromHex(vectors.join.mac), Number.NaN);
  expect(run()).rejects.toThrow(TypeError);
});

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
  const recovery = {
    signing: (await signingKeys()).publicKey,
    wrapping: (await wrappingKeys()).publicKey,
  };

  const key = epochKey(1);
  const signer = { kind: "device" as const, id: card.id, keys };
  const draft = { kind: "founding" as const, device: card, recovery, key };
  const wire = await signEntry(generation, signer, draft);
  return { wire, fingerprint: await rootFingerprint(wire), founder: card.id, box, key };
}

test("an envelope sealed under one generation does not open under the other", async () => {
  const key = new EpochKey(1, fromHex(vectors.names.secret));
  for (const generation of GENERATIONS)
    for (const purpose of ["events", "blobs", "labels"] as const) {
      const same = await subkey(generation, key, purpose);
      const other = await subkey(otherThan(generation), key, purpose);
      const sealed = await seal(same, new Uint8Array([7]), "ad");

      expect([...(await open(same, sealed, "ad"))]).toEqual([7]);
      expect(await refusal(() => open(other, sealed, "ad"))).toBe("envelope-unauthentic");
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

    const { event } = await signEvent(
      generation,
      author,
      "event-generation",
      authored[0]!.envelope,
      undefined,
    );

    expect(await refusal(() => verifyEvent(generation, membership, event))).toBe("none");
    expect(await refusal(() => verifyEvent(other, membership, event))).toBe("event-signature");

    const { wire, fingerprint, founder, box, key } = await foundingUnder(generation);
    const founded = await verifyChain(generation, [wire], { fingerprint });
    const [wrap] = founded.wraps.get(founder) ?? [];
    const bundle = await unwrapBundle(generation, box, wrap!);

    expect(bundle.map((epoch) => hex(epoch.secret))).toEqual([hex(key.secret)]);
    expect(await refusal(() => unwrapBundle(other, box, wrap!))).toBe("envelope-unauthentic");
    expect(await refusal(() => verifyChain(other, [wire], { fingerprint }))).toBe(
      "entry-signature",
    );
  }
});

test("a bundle wrapped under one generation does not unwrap under the other", async () => {
  const box = await wrappingKeys();
  const recipient = { id: core.randomId(), wrapping: box.publicKey };
  for (const generation of GENERATIONS) {
    const wrap = await core.wrapBundle(generation, recipient, [epochKey(1)]);

    expect((await unwrapBundle(generation, box, wrap)).map((key) => key.epoch)).toEqual([1]);
    expect(await refusal(() => unwrapBundle(otherThan(generation), box, wrap))).toBe(
      "envelope-unauthentic",
    );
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

test("a primitive called without its generation does not compile", async () => {
  const key = epochKey(1);
  const keys = await signingKeys();
  const box = await wrappingKeys();
  const { membership, signer } = await founderSigner();

  const message = new Uint8Array();
  const recipient = { id: core.randomId(), wrapping: box.publicKey };
  const draft = {
    kind: "founding" as const,
    device: await newCard(),
    recovery: { signing: keys.publicKey, wrapping: box.publicKey },
    key,
  };

  const omitted = [
    // @ts-expect-error
    () => subkey(key, "events"),
    // @ts-expect-error
    () => core.wrapBundle(recipient, [key]),
    // @ts-expect-error
    () => unwrapBundle(box, { recipient: recipient.id, ephemeral: message, envelope: message }),
    // @ts-expect-error
    () => core.recoveryKeys(new Uint8Array(32)),
    // @ts-expect-error
    () => core.sign("request", keys, message),
    // @ts-expect-error
    () => core.verify("request", keys.publicKey, message, message),
    // @ts-expect-error
    () => signEvent(signer, "event", message, undefined),
    // @ts-expect-error
    () => verifyEvent(membership, authored[0]!),
    // @ts-expect-error
    () => signEntry(signer, draft),
    // @ts-expect-error
    () => signEntry(signer, { kind: "epoch", key: epochKey(3) }, membership),
    // @ts-expect-error
    () => verifyChain([], vault()),
  ];

  expect(omitted).toHaveLength(11);
});

test("@renga/core exposes no deterministic core that takes a nonce or entropy", () => {
  const names = Object.keys(core);

  expect(names.filter((name) => name.endsWith("With"))).toEqual([]);
  expect(names).toContain("PROTOCOL");
  expect(core.PROTOCOL).toBe(1);
});
