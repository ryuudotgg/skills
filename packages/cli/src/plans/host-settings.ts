import { lstatSync } from "node:fs";
import { type Json, JsonNumber, type JsonObject, object, parseJson } from "../install/json.ts";
import {
  CHANGED,
  checkTargetWrite,
  readTarget,
  type TargetFile,
  type WriteOutcome,
} from "../install/settings-file.ts";

export type Places = {
  placeOf(path: string): string | undefined;
  key(path: string): string;
};

type Span = { readonly start: number; readonly end: number };

export type Entry = {
  readonly value: string;
  readonly place: string | undefined;
  readonly spans: readonly Span[];
};

export type Scope = { readonly label: string; readonly entries: readonly Entry[] };

export type HostFormat = {
  scopes(text: string, places: Places): Scope[];
  token(place: string, was: string): string;
  check(before: string, after: string, places: Places): boolean;
};

export type HostFile = { readonly path: string; readonly format: HostFormat };

export type Write = (file: TargetFile, content: string) => WriteOutcome;

type Plan =
  | { readonly kind: "none" }
  | {
      readonly kind: "edit";
      readonly file: TargetFile;
      readonly text: string;
      readonly moved: number;
    }
  | { readonly kind: "stop"; readonly why: string };

export type Moved = {
  readonly lines: readonly string[];
  readonly failure?: string;
  readonly texts: ReadonlyMap<string, string>;
};

const NONE: Plan = { kind: "none" };

const ATTEMPTS = 3;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clash(scopes: readonly Scope[], places: Places): string | undefined {
  for (const { label, entries } of scopes) {
    const held = new Map<string, Entry>();
    for (const entry of entries) {
      const end = entry.place ?? entry.value;
      const other = held.get(places.key(end));
      if (other !== undefined && (other.place !== undefined || entry.place !== undefined))
        return `${other.value} and ${entry.value} would both be ${end} in ${label}`;

      held.set(places.key(end), entry);
    }
  }

  return undefined;
}

function spliced(text: string, moving: readonly Entry[], format: HostFormat): string {
  const edits = moving
    .flatMap((entry) =>
      entry.spans.map((span) => ({
        ...span,
        token: format.token(entry.place!, text.slice(span.start, span.end)),
      })),
    )
    .sort((a, b) => b.start - a.start);

  let next = text;
  for (const edit of edits) next = next.slice(0, edit.start) + edit.token + next.slice(edit.end);
  return next;
}

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function plan(host: HostFile, places: Places): Plan {
  if (absent(host.path)) return NONE;

  const file = readTarget(host.path);
  if ("refused" in file) return { kind: "stop", why: file.refused };
  if (file.text === undefined) return NONE;

  let scopes: Scope[];
  try {
    scopes = host.format.scopes(file.text, places);
  } catch (error) {
    return { kind: "stop", why: `cannot parse it: ${message(error)}` };
  }

  const moving = scopes.flatMap((scope) => scope.entries).filter((entry) => entry.place);
  const clashing = clash(scopes, places);
  if (clashing !== undefined) return { kind: "stop", why: clashing };

  const text = spliced(file.text, moving, host.format);
  if (!host.format.check(file.text, text, places))
    return { kind: "stop", why: "the edit does not reach every entry it moves" };

  return moving.length === 0 ? NONE : { kind: "edit", file, text, moved: moving.length };
}

function rewrote(host: HostFile, moved: number): string {
  return `rewrote ${host.path}: ${moved} entries`;
}

function checked(file: TargetFile, content: string): WriteOutcome {
  const why = checkTargetWrite(file, content);
  return why === undefined ? { outcome: "written" } : { outcome: "refused", reason: why };
}

type Result = { line?: string; real?: string; text?: string; why?: string };

function moveOne(host: HostFile, places: Places, write: Write): Result {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const planned = plan(host, places);
    if (planned.kind === "none") return {};
    if (planned.kind === "stop") return { why: planned.why };

    const written = write(planned.file, planned.text);
    if (written.outcome !== "refused")
      return { line: rewrote(host, planned.moved), real: planned.file.real, text: planned.text };

    if (written.reason !== CHANGED) return { why: written.reason };
  }

  return { why: `${CHANGED} ${ATTEMPTS} times` };
}

export function checkHostFiles(hosts: readonly HostFile[], places: Places): string | undefined {
  for (const host of hosts) {
    const { why } = moveOne(host, places, checked);
    if (why !== undefined) return `cannot move the entries in ${host.path}: ${why}`;
  }

  return undefined;
}

export function moveHostFiles(
  hosts: readonly HostFile[],
  places: Places,
  dryRun: boolean,
  write: Write,
): Moved {
  const lines: string[] = [];
  const failures: string[] = [];
  const texts = new Map<string, string>();
  for (const host of hosts) {
    const moved = moveOne(host, places, dryRun ? checked : write);
    if (moved.line !== undefined) lines.push(moved.line);
    if (dryRun && moved.real !== undefined && moved.text !== undefined)
      texts.set(moved.real, moved.text);

    if (moved.why !== undefined) failures.push(`${host.path}: ${moved.why}`);
  }

  return failures.length === 0 ? { lines, texts } : { lines, texts, failure: failures.join("; ") };
}

function claudeScopes(text: string, places: Places): Scope[] {
  const projects: Entry[] = [];
  const repos = new Map<string, Entry[]>();
  parseJson(text, ({ start, end, value, at, key }) => {
    const [top, repo, index] = at;
    const entry = () => ({ value, place: places.placeOf(value), spans: [{ start, end }] });
    const listed =
      !key && at.length === 3 && top === "githubRepoPaths" && typeof index === "number";

    if (key && at.length === 1 && top === "projects") projects.push(entry());
    else if (listed && typeof repo === "string") {
      if (!repos.has(repo)) repos.set(repo, []);
      repos.get(repo)!.push(entry());
    }
  });

  const paths = [...repos].map(([repo, entries]) => ({
    label: `githubRepoPaths ${repo}`,
    entries,
  }));

  return [{ label: "projects", entries: projects }, ...paths];
}

function renamedKeys(value: JsonObject, places: Places): JsonObject {
  const renamed: JsonObject = Object.create(null);
  for (const [key, entry] of Object.entries(value)) renamed[places.placeOf(key) ?? key] = entry;
  return renamed;
}

function renamedItems(value: JsonObject, places: Places): JsonObject {
  const renamed: JsonObject = Object.create(null);
  for (const [key, entry] of Object.entries(value))
    renamed[key] = Array.isArray(entry)
      ? entry.map((item) => (typeof item === "string" ? (places.placeOf(item) ?? item) : item))
      : entry;

  return renamed;
}

function claudeMoved(value: Json, places: Places): Json {
  const top = object(value);
  if (top === undefined) return value;

  const moved: JsonObject = Object.create(null);
  for (const [key, entry] of Object.entries(top)) {
    const inner = object(entry);
    moved[key] =
      inner === undefined
        ? entry
        : key === "projects"
          ? renamedKeys(inner, places)
          : key === "githubRepoPaths"
            ? renamedItems(inner, places)
            : entry;
  }

  return moved;
}

function sameJson(one: Json, other: Json): boolean {
  if (one instanceof JsonNumber || other instanceof JsonNumber)
    return one instanceof JsonNumber && other instanceof JsonNumber && one.text === other.text;

  if (Array.isArray(one) || Array.isArray(other))
    return (
      Array.isArray(one) &&
      Array.isArray(other) &&
      one.length === other.length &&
      one.every((item, index) => sameJson(item, other[index]!))
    );

  if (one === null || other === null || typeof one !== "object" || typeof other !== "object")
    return one === other;

  const keys = Object.keys(one);
  const others = Object.keys(other);
  return (
    keys.length === others.length &&
    keys.every((key, index) => key === others[index] && sameJson(one[key]!, other[key]!))
  );
}

export const claudeState: HostFormat = {
  scopes: claudeScopes,
  token: (place) => JSON.stringify(place),
  check(before, after, places) {
    try {
      return sameJson(claudeMoved(parseJson(before), places), parseJson(after));
    } catch {
      return false;
    }
  },
};

type Table = Record<string, unknown>;

const KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;
const DOT = String.raw`[ \t]*\.[ \t]*`;
const HEADER = new RegExp(
  String.raw`^\uFEFF?[ \t]*\[[ \t]*(${KEY})${DOT}(${KEY})(?:${DOT}${KEY})*[ \t]*\][ \t]*(?:#[^\n]*)?\r?$`,
  "dgm",
);

function table(value: unknown): Table | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? (value as Table) : undefined;
}

function keyName(token: string): string | undefined {
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) return token;

  try {
    const { key } = Bun.TOML.parse(`key = ${token}`) as Table;
    return typeof key === "string" ? key : undefined;
  } catch {
    return undefined;
  }
}

function probeKey(projects: Table): string {
  let key = "\0probe";
  while (Object.hasOwn(projects, key)) key += "\0";
  return key;
}

// A line shaped like a header can sit in a multi-line string or a comment, and only a parse tells them apart.
function realHeader(text: string, { start, end }: Span, probe: string): boolean {
  try {
    const probed = Bun.TOML.parse(text.slice(0, start) + JSON.stringify(probe) + text.slice(end));
    return Object.hasOwn(table((probed as Table).projects) ?? {}, probe);
  } catch {
    return false;
  }
}

function codexScopes(text: string, places: Places): Scope[] {
  const projects = table((Bun.TOML.parse(text) as Table).projects);
  if (projects === undefined) return [];

  const moves = new Map(Object.keys(projects).map((key) => [key, places.placeOf(key)]));
  const probe = probeKey(projects);
  const spans = new Map<string, Span[]>();
  for (const match of text.matchAll(HEADER)) {
    const name = keyName(match[2]!);
    if (keyName(match[1]!) !== "projects" || name === undefined || !moves.get(name)) continue;

    const [start, end] = match.indices![2]!;
    if (!realHeader(text, { start, end }, probe)) continue;
    if (!spans.has(name)) spans.set(name, []);
    spans.get(name)!.push({ start, end });
  }

  const entries = [...moves].map(([value, place]) => ({
    value,
    place,
    spans: spans.get(value) ?? [],
  }));

  return [{ label: "projects", entries }];
}

function literal(place: string): boolean {
  return [...place].every(
    (char) => char === "\t" || (char >= " " && char !== "'" && char !== "\x7f"),
  );
}

function codexMoved(value: Table, places: Places): Table {
  const projects = table(value.projects);
  if (projects === undefined) return value;

  const moved = Object.entries(projects).map(([key, entry]) => [places.placeOf(key) ?? key, entry]);
  return { ...value, projects: Object.fromEntries(moved) };
}

export const codexConfig: HostFormat = {
  scopes: codexScopes,
  token: (place, was) =>
    was.startsWith("'") && literal(place)
      ? `'${place}'`
      : JSON.stringify(place).replaceAll("\x7f", "\\u007F"),
  check(before, after, places) {
    try {
      const moved = codexMoved(Bun.TOML.parse(before) as Table, places);
      return Bun.deepEquals(moved, Bun.TOML.parse(after), true);
    } catch {
      return false;
    }
  },
};
