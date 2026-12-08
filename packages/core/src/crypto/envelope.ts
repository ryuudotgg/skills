import { concat, hex, own, systemEntropy, u16, utf8, type Bytes, type Entropy } from "./bytes.ts";
import {
  ENVELOPE,
  LAYOUT,
  NAMES,
  checkEpoch,
  isGeneration,
  refuse,
  type Generation,
} from "./protocol.ts";

export class EpochKey {
  readonly epoch: number;
  readonly #secret: Bytes;

  constructor(epoch: number, secret: Uint8Array) {
    if (secret.length !== LAYOUT.key) refuse("malformed");
    this.epoch = checkEpoch(epoch);
    this.#secret = own(secret);
  }

  get secret(): Bytes {
    return own(this.#secret);
  }
}

export type SealPurpose = "events" | "blobs" | "labels";

export type Purpose = SealPurpose | "leases";

export type Subkey<P extends Purpose> = {
  readonly purpose: P;
  readonly generation: Generation;
  readonly epoch: number;
  readonly key: CryptoKey;
};

const AES = { name: "AES-GCM", length: 256 } as const;

const HMAC = { name: "HMAC", hash: "SHA-256", length: 256 } as const;

export function epochKeyWith(entropy: Entropy, epoch: number): EpochKey {
  return new EpochKey(epoch, entropy(LAYOUT.key));
}

export function epochKey(epoch: number): EpochKey {
  return epochKeyWith(systemEntropy, epoch);
}

type Derived = { algorithm: typeof AES | typeof HMAC; usages: KeyUsage[] };

const DERIVED: Record<"aes" | "hmac", Derived> = {
  aes: { algorithm: AES, usages: ["encrypt", "decrypt"] },
  hmac: { algorithm: HMAC, usages: ["sign"] },
};

export async function hkdf(
  secret: Uint8Array,
  label: string,
  salt: Uint8Array = new Uint8Array(),
  into: Derived = DERIVED.aes,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", own(secret), "HKDF", false, ["deriveKey"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: own(salt), info: utf8(label) };
  return crypto.subtle.deriveKey(params, base, into.algorithm, false, into.usages);
}

const DERIVATIONS = new WeakMap<EpochKey, Map<string, Promise<CryptoKey>>>();
export async function subkey<P extends Purpose>(
  generation: Generation,
  key: EpochKey,
  purpose: P,
): Promise<Subkey<P>> {
  if (purpose === "leases" && key.epoch !== 1) refuse("epoch-mismatch");

  const derivations = DERIVATIONS.get(key) ?? new Map<string, Promise<CryptoKey>>();
  DERIVATIONS.set(key, derivations);

  const name = `${generation}/${purpose}`;
  const into = purpose === "leases" ? DERIVED.hmac : DERIVED.aes;
  const derived =
    derivations.get(name) ??
    hkdf(key.secret, NAMES[generation].labels[purpose], new Uint8Array(), into);

  derivations.set(name, derived);

  return { purpose, generation, epoch: key.epoch, key: await derived };
}

export async function sealWith(
  entropy: Entropy,
  generation: Generation,
  key: CryptoKey,
  epoch: number,
  plaintext: Uint8Array,
  associated: string,
): Promise<Bytes> {
  const head = concat([generation], u16(checkEpoch(epoch)));
  const nonce = entropy(ENVELOPE.nonce);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: concat(head, utf8(associated)) },
    key,
    own(plaintext),
  );

  return concat(head, nonce, new Uint8Array(ciphertext));
}

export function seal(
  key: Subkey<SealPurpose>,
  plaintext: Uint8Array,
  associated: string,
): Promise<Bytes> {
  return sealWith(systemEntropy, key.generation, key.key, key.epoch, plaintext, associated);
}

export function envelopeHeader(envelope: Uint8Array): { generation: Generation; epoch: number } {
  if (envelope.length < ENVELOPE.overhead) refuse("envelope-truncated");

  const marker = envelope[0] ?? 0;
  if (!isGeneration(marker)) return refuse("envelope-version");

  return { generation: marker, epoch: checkEpoch(((envelope[1] ?? 0) << 8) | (envelope[2] ?? 0)) };
}

export function envelopeEpoch(envelope: Uint8Array): number {
  return envelopeHeader(envelope).epoch;
}

export async function openWith(
  key: CryptoKey,
  epoch: number,
  envelope: Bytes,
  associated: string,
): Promise<Bytes> {
  if (envelopeEpoch(envelope) !== epoch) refuse("epoch-mismatch");

  const head = envelope.slice(0, ENVELOPE.header);
  const nonce = envelope.slice(ENVELOPE.header, ENVELOPE.header + ENVELOPE.nonce);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: concat(head, utf8(associated)) },
      key,
      envelope.subarray(ENVELOPE.header + ENVELOPE.nonce),
    );

    return new Uint8Array(plaintext);
  } catch {
    return refuse("envelope-unauthentic");
  }
}

export async function open(
  key: EpochKey,
  purpose: SealPurpose,
  envelope: Uint8Array,
  associated: string,
): Promise<Bytes> {
  const bytes = own(envelope);
  const derived = await subkey(envelopeHeader(bytes).generation, key, purpose);
  return openWith(derived.key, key.epoch, bytes, associated);
}

export async function leaseKey(
  leases: Subkey<"leases">,
  project: string,
  plan: string,
): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", leases.key, utf8(`${project}/${plan}`));
  return hex(new Uint8Array(mac));
}
