import { concat, equal, hex, own, parseId, sha256, utf8, type Bytes, type Id } from "./bytes.ts";
import { envelopeHeader } from "./envelope.ts";
import { signAs, verifies, type SigningKeys } from "./keys.ts";
import type { Membership } from "./membership.ts";
import { LAYOUT, refuse, type Generation } from "./protocol.ts";

export type AuthorTail = { readonly sequence: number; readonly hash: Bytes };

export type AuthoredEvent = {
  readonly id: string;
  readonly author: Id;
  readonly sequence: number;
  readonly previous: Bytes;
  readonly envelope: Bytes;
  readonly signature: Bytes;
};

export const NO_HASH: Bytes = new Uint8Array(LAYOUT.hash);

function eventBody(event: Omit<AuthoredEvent, "signature">): Bytes {
  if (!/^[\x21-\x7e]{1,255}$/.test(event.id) || event.previous.length !== LAYOUT.hash)
    refuse("malformed");

  const fields = [event.id, parseId(event.author), String(event.sequence), hex(event.previous)];
  return concat(utf8(fields.map((field) => `${field}\n`).join("")), event.envelope);
}

export function eventHash(event: AuthoredEvent): Promise<Bytes> {
  return sha256(eventBody(event));
}

export async function signEvent(
  generation: Generation,
  author: { readonly id: Id; readonly keys: SigningKeys },
  id: string,
  envelope: Uint8Array,
  tail: AuthorTail | undefined,
): Promise<{ event: AuthoredEvent; tail: AuthorTail }> {
  const sequence = (tail?.sequence ?? 0) + 1;
  const unsigned = {
    id,
    author: author.id,
    sequence,
    previous: own(tail?.hash ?? NO_HASH),
    envelope: own(envelope),
  };

  if (envelopeHeader(envelope).generation !== generation)
    throw new TypeError("an event signs under the generation its envelope was sealed under");

  const body = eventBody(unsigned);
  const signature = await signAs(generation, "event", author.keys, body);
  return { event: { ...unsigned, signature }, tail: { sequence, hash: await sha256(body) } };
}

export async function verifyEvent(membership: Membership, event: AuthoredEvent): Promise<void> {
  const member = membership.devices.get(event.author);
  if (member === undefined) return refuse("event-author");

  const { generation, epoch } = envelopeHeader(event.envelope);
  if (membership.generations.get(epoch) !== generation) refuse("event-epoch");

  const { revoked } = member;
  if (epoch < member.joined.epoch || epoch > membership.checkpoint.epoch) refuse("event-epoch");
  if (revoked !== undefined && epoch >= revoked.epoch) refuse("event-epoch");

  const body = eventBody(event);
  if (!(await verifies(generation, "event", member.signing, body, event.signature)))
    refuse("event-signature");

  const { sequence, previous } = event;
  if (!Number.isSafeInteger(sequence) || sequence < 1) refuse("event-chain");
  if (equal(previous, NO_HASH) !== (sequence === 1)) refuse("event-chain");
  if (revoked === undefined) return;

  const { cutoff } = revoked;
  if (sequence > cutoff.sequence) refuse("event-cutoff");
  if (sequence === cutoff.sequence && !equal(await sha256(body), cutoff.hash))
    refuse("event-cutoff");
}
