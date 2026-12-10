import { NAMES, PROTOCOL } from "@renga/core";
import { Refusal } from "./refusal.ts";
import { malformed } from "./wire.ts";

export const OFFERED = { min: PROTOCOL, max: PROTOCOL } as const;

export const PREFIX = NAMES[PROTOCOL].header;

const RETIRED = `${NAMES[1].header}protocol`;

const CURRENT = `${PREFIX}protocol`;
export function spokenOf(headers: Headers): string {
  const retired = headers.get(RETIRED);
  if (retired !== null && [...headers.keys()].some((name) => name.startsWith(PREFIX)))
    malformed("prefix");

  const [name, wire] = retired === null ? [CURRENT, PROTOCOL] : [RETIRED, 1];
  const spoken = headers.get(name) ?? String(wire);
  if (!/^\d{1,6}$/.test(spoken)) malformed(name);

  const number = Number(spoken);
  if (number !== wire && number in NAMES) malformed(name);

  return spoken;
}

export function checkProtocol(spoken: string): void {
  const number = Number(spoken);
  if (number < OFFERED.min || number > OFFERED.max)
    throw new Refusal("protocol", { spoken, min: OFFERED.min, max: OFFERED.max });
}
