import * as core from "@renga/core";
import {
  CryptoRefusal,
  parseId,
  seal,
  signingKeys,
  verifyChain,
  wrappingKeys,
  type AuthoredEvent,
  type Membership,
  type RefusalReason,
} from "@renga/core";
import { fromHex, hex } from "../src/crypto/bytes.ts";
import { seeded } from "../src/crypto/keys.ts";
import vectors from "../src/crypto/vectors.json";

export async function refusal(run: () => unknown): Promise<RefusalReason | "none"> {
  try {
    await run();
    return "none";
  } catch (error) {
    if (error instanceof CryptoRefusal) return error.reason;
    throw error;
  }
}

export function eventFrom(fields: (typeof vectors.authorChain.events)[number]): AuthoredEvent {
  return {
    id: fields.id,
    author: parseId(fields.author),
    sequence: fields.sequence,
    previous: fromHex(fields.previous),
    envelope: fromHex(fields.envelope),
    signature: fromHex(fields.signature),
  };
}

export function chainWires(): Uint8Array<ArrayBuffer>[] {
  return vectors.chain.entries.map(fromHex);
}

export const vault = () => ({ fingerprint: fromHex(vectors.chain.fingerprint) });
export async function chainMembership(entries = vectors.chain.entries.length): Promise<Membership> {
  return verifyChain(chainWires().slice(0, entries), vault());
}

export const authored = vectors.authorChain.events.map(eventFrom);

export async function founderOrMemberKeys(publicHex: string) {
  const seeds = vectors.chain.entropy.filter((chunk) => chunk.length === 64);
  for (const seed of seeds) {
    const pair = await seeded("Ed25519", fromHex(seed), false);
    if (hex(pair.publicKey) === publicHex) return pair;
  }

  throw new Error("no chain seed signs with that public key");
}

export async function founderSigner() {
  const membership = await chainMembership();
  const id = parseId(vectors.chain.founder);
  const keys = await founderOrMemberKeys(hex(membership.devices.get(id)!.signing));
  return { membership, signer: { kind: "device" as const, id, keys } };
}

export async function newCard(): Promise<core.DeviceCard> {
  return {
    id: core.randomId(),
    signing: (await signingKeys()).publicKey,
    wrapping: (await wrappingKeys()).publicKey,
    label: new Uint8Array(),
  };
}

export async function openRaw(raw: string, sealed: Uint8Array, associated: string) {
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

export async function opensUnder(raw: string, key: core.Subkey<core.SealPurpose>) {
  return openRaw(raw, await seal(key, new Uint8Array([1, 2, 3]), "ad"), "ad");
}

export const beforeRevocation = () => chainMembership(2);
