import { existsSync } from "node:fs";
import { replaceDurably } from "./index-tsv.ts";
import {
  inside,
  placeUnder,
  readRelocations,
  recordPath,
  type Relocation,
} from "./relocation-record.ts";

export {
  readRelocations,
  relocationRecord,
  RELOCATIONS,
  type Place,
  type Relocation,
  type RelocationRecord,
} from "./relocation-record.ts";

function writeRelocations(plans: string, rows: readonly Relocation[]): void {
  const unique = new Map<string, Relocation>();
  for (const row of rows)
    if (row.source !== row.target) unique.set(`${row.source}\t${row.target}`, row);

  const text = [...unique.values()]
    .map((row) => `${row.source}\t${row.target}\t${row.at ?? ""}\n`)
    .join("");

  replaceDurably(recordPath(plans), text);
}

export function writePending(plans: string, sources: readonly string[], target: string): void {
  const moving = new Set(sources);
  const kept = readRelocations(plans).filter((row) =>
    row.at === null
      ? row.target !== target && (!moving.has(row.source) || existsSync(row.target))
      : !moving.has(row.source) || row.target !== target,
  );

  writeRelocations(plans, [
    ...kept,
    ...[...moving].map((source) => ({ source, target, at: null })),
  ]);
}

export function settleRelocation(plans: string, target: string, at: number): void {
  const known = readRelocations(plans);
  const sources = known.flatMap((row) =>
    row.at === null && row.target === target ? row.source : [],
  );

  const rows = known.map((row) => {
    if (row.target === target) return { ...row, at: row.at ?? at };
    const moved = sources.find((source) => inside(row.target, source));
    return moved === undefined ? row : { ...row, target: placeUnder(row.target, moved, target) };
  });

  const nested = known.flatMap((row) =>
    row.at === null || row.target === target
      ? []
      : sources
          .filter((source) => source !== row.target && inside(source, row.target))
          .map((source) => ({ source: placeUnder(source, row.target, row.source), target, at })),
  );

  writeRelocations(plans, [...rows, ...nested]);
}

export function dropPending(plans: string, target: string): void {
  const kept = readRelocations(plans).filter((row) => row.at !== null || row.target !== target);
  writeRelocations(plans, kept);
}
