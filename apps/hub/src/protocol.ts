import { NAMES, generationOf, type Generation } from "@renga/core";
import type { Chain } from "./chain.ts";
import { Refusal } from "./refusal.ts";
import { malformed } from "./wire.ts";

export type Range = { readonly min: Generation; readonly max: Generation };

export function vaultGeneration(chain: Chain): Generation | undefined {
  return chain.kind === "founded" ? generationOf(chain.membership) : undefined;
}

export function offered(configured: Range, chain: Chain): Range {
  const generation = vaultGeneration(chain);
  if (generation === undefined || generation <= configured.min) return configured;
  return { min: generation, max: generation > configured.max ? generation : configured.max };
}

const SPOKEN: readonly Generation[] = [1, 2];

export function rangeOf(max: string | undefined): Range {
  if (max === undefined || max === "") return { min: 1, max: 2 };
  if (max === "1" || max === "2") return { min: 1, max: Number(max) as Generation };
  throw new RangeError(`HUB_PROTOCOL_MAX is 1 or 2, not ${max}`);
}

export function prefixOf(protocol: Generation): string {
  return NAMES[protocol].header;
}

export function wireOf(headers: Headers): Generation | "mixed" {
  const names = [...headers.keys()];
  const used = SPOKEN.filter((protocol) =>
    names.some((name) => name.startsWith(prefixOf(protocol))),
  );

  return used.length > 1 ? "mixed" : (used[0] ?? 1);
}

export function spokenOf(headers: Headers, wire: Generation): string {
  const name = `${prefixOf(wire)}protocol`;
  const spoken = headers.get(name) ?? String(wire);
  if (!/^\d{1,6}$/.test(spoken)) malformed(name);

  const number = Number(spoken);
  if (number !== wire && number in NAMES) malformed(name);

  return spoken;
}

export function checkProtocol(spoken: string, wire: Generation, range: Range): Generation {
  const number = Number(spoken);
  if (number < range.min || number > range.max)
    throw new Refusal("protocol", { spoken, min: range.min, max: range.max });

  return wire;
}
