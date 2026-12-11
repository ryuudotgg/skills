import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readSync as readBytes, statSync } from "node:fs";
import { join } from "node:path";
import {
  BLOB_MAX,
  policyAllows,
  CHUNK_SIZE,
  SESSION_EVENT,
  TRANSCRIPT_EVENT,
  type Host,
  type SessionPolicy,
  type TranscriptRecord,
} from "@renga/core";
import { compressed } from "../plans/compressed.ts";
import { newestFacts } from "../plans/machine.ts";
import { relocationRecord, type RelocationRecord } from "../plans/relocations.ts";
import { appendEvent, locatorOf, sha256, write, type Store } from "../plans/store.ts";
import { readSync } from "../read.ts";
import { readBaselines, unresumed, type Baseline } from "./baseline.ts";
import { digestText, foldDigest, freshDigest, type Digest } from "./digest.ts";
import { RULES_SHA256 } from "./gitleaks.ts";
import { parseTimestamp } from "./jsonl.ts";
import {
  localLinks,
  policyChanges,
  SCAN_DB,
  sessionKey,
  sessionPolicy,
  sessionProjects,
  statsWindows,
  type Window,
} from "./policy.ts";
import { envSecrets, redact } from "./redact.ts";
import { firstLine, lines, parsed, type FileState } from "./transcripts.ts";

export const IDLE_MS = 10 * 60 * 1000;

export type ChunkLimits = {
  readonly deadline: number;
  readonly now?: () => number;
  readonly bytes: number;
  readonly room?: () => number;
  readonly perChunk?: number;
  readonly blind?: number;
};

export type Unfit = { readonly id: string; readonly size: number };

export type Chunked = { made: number; withheld: number; refused?: Unfit };

type Source = {
  key: string;
  host: Host;
  session: string;
  path: string;
  cwd: string | null;
  generation: number;
  vacated: readonly string[];
  project: string;
  plan: string;
  projects: ReadonlySet<string>;
  policy: SessionPolicy;
  windows: readonly Window[];
};

type Cursor = {
  path: string;
  head: string;
  generation: number;
  series: number;
  chunk: number;
  line: number;
  offset: number;
  withheld: number;
  digest: Digest;
};

type Position = Omit<Cursor, "digest">;

type Origin = { cwd: string; root: string; home: string };

type Pending = { lines: Buffer[]; bytes: number; first: number };

type Hidden = { start: number; last: number; offset: number };

type Judged = [raw: Buffer, end: number, inside: boolean];

type End = {
  last: number;
  offset: number;
  origin: Origin | undefined;
  secrets: readonly string[];
};

const NEWLINE = Buffer.from("\n");

class Spent extends Error {}

type MainFile = {
  path: string;
  cwd: string | null;
  generation: number;
  vacated: readonly string[];
};

type Scanned = {
  files: Map<string, MainFile>;
  seeded: boolean;
  baselines: Map<string, Baseline>;
};

export function mainFiles(root: string): Map<string, MainFile> {
  return scanned(root).files;
}

export function mainFile(
  root: string,
  host: Host,
  session: string,
): Pick<MainFile, "path" | "cwd"> | undefined {
  const path = join(root, SCAN_DB);
  if (!existsSync(path)) return undefined;

  const db = new Database(path, { readonly: true });
  try {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'")
      .get();

    if (!table) return undefined;

    const row = db
      .query(
        `SELECT path, json_extract(state, '$.seen.cwd') AS cwd FROM files
         WHERE subagent = 0 AND host = ? AND session = ? ORDER BY path DESC LIMIT 1`,
      )
      .get(host, session) as Pick<MainFile, "path" | "cwd"> | null;

    return row ?? undefined;
  } finally {
    db.close();
  }
}

function scanned(root: string): Scanned {
  const found = new Map<string, MainFile>();
  const path = join(root, SCAN_DB);
  if (!existsSync(path)) return { files: found, seeded: false, baselines: new Map() };

  const db = new Database(path, { readonly: true });
  try {
    const snapshot = db
      .transaction(() => {
        const tables = new Set(
          (
            db
              .query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('files', 'moved', 'meta', 'baselines')",
              )
              .all() as { name: string }[]
          ).map((row) => row.name),
        );

        if (!tables.has("files")) return undefined;

        const moves = tables.has("moved")
          ? (db.query("SELECT path, successor FROM moved").all() as {
              path: string;
              successor: string;
            }[])
          : [];

        const rows = db
          .query("SELECT path, host, session, state FROM files WHERE subagent = 0 ORDER BY path")
          .all() as { path: string; host: Host; session: string; state: string }[];

        const seeded =
          tables.has("meta") && db.query("SELECT 1 FROM meta WHERE key = 'moved'").get() !== null;

        const baselines = tables.has("baselines") ? readBaselines(db) : new Map<string, Baseline>();
        return { moves, rows, seeded, baselines };
      })
      .deferred();

    if (snapshot === undefined) return { files: found, seeded: false, baselines: new Map() };

    const vacated = new Map<string, string[]>();
    for (const move of snapshot.moves)
      vacated.set(move.successor, [...(vacated.get(move.successor) ?? []), move.path]);

    for (const row of snapshot.rows) {
      const key = sessionKey(row.host, row.session);
      const state = JSON.parse(row.state) as FileState;
      found.set(key, {
        path: row.path,
        cwd: state.seen.cwd,
        generation: state.generation ?? 0,
        vacated: vacated.get(row.path) ?? [],
      });
    }

    return { files: found, seeded: snapshot.seeded, baselines: snapshot.baselines };
  } finally {
    db.close();
  }
}

type NewestSession = Pick<Source, "key" | "host" | "session" | "project" | "plan">;

export function newestSessions(db: Database): Map<string, NewestSession> {
  const rows = db
    .query(
      `SELECT project, plan, payload FROM events
       WHERE type = ? AND legacy = 0 AND quarantined IS NULL ORDER BY wall, counter, machine, id`,
    )
    .all(SESSION_EVENT) as { project: string; plan: string; payload: string }[];

  const latest = new Map<string, NewestSession>();
  for (const row of rows) {
    const { host, session } = JSON.parse(row.payload) as { host: Host; session: string };
    const key = sessionKey(host, session);
    latest.set(key, { key, host, session, project: row.project, plan: row.plan });
  }

  return latest;
}

function sources(store: Store, root: string): Source[] {
  const linked = sessionProjects(store, localLinks(root));
  const changes = policyChanges(store);
  const policies = new Map(changes.map((change) => [change.project, change.policy]));
  const { files, seeded, baselines } = scanned(root);
  if (!seeded) return [];

  const latest = newestSessions(store.db);
  const foreign = unresumed(store, baselines);

  const tracked = new Set(
    (store.db.query("SELECT key FROM transcript_cursors").all() as { key: string }[]).map(
      (row) => row.key,
    ),
  );

  return [...latest.values()].flatMap((known) => {
    const file = files.get(known.key);
    const projects = linked.get(known.key) ?? new Set<string>();
    const policy = sessionPolicy(policies, projects);
    const read = policy !== "off" || tracked.has(known.key);
    if (file === undefined || !read || foreign.has(known.key)) return [];

    return [{ ...known, ...file, projects, policy, windows: statsWindows(changes, projects) }];
  });
}

// Restore reads a series from chunk 0, so lines withheld before its first upload leave 0 free.
function afterWithheld(chunk: number): number {
  return chunk === 0 ? 0 : chunk + 1;
}

function uploads(policy: SessionPolicy): boolean {
  return policyAllows(policy, "redacted");
}

function bounded(text: string): Buffer {
  const bytes = Buffer.from(text);
  if (bytes.length <= BLOB_MAX) return bytes;

  const marker = `\n[dropped ${bytes.length} bytes past the blob cap]\n`;
  return Buffer.from(bytes.subarray(0, BLOB_MAX - 1024).toString() + marker);
}

export function forgetDigests(store: Store, records: readonly { host: Host; session: string }[]) {
  for (const { host, session } of records)
    store.db.run("UPDATE transcript_cursors SET digest = ? WHERE key = ?", [
      JSON.stringify(freshDigest(host)),
      sessionKey(host, session),
    ]);
}

function positionOf(store: Store, key: string): Position | undefined {
  const row = store.db
    .query(
      `SELECT path, head, generation, series, chunk, line, offset, withheld
       FROM transcript_cursors WHERE key = ?`,
    )
    .get(key) as Position | null;

  return row ?? undefined;
}

function digestFor(store: Store, source: Source, resumed: boolean): Digest {
  if (!resumed) return freshDigest(source.host);

  const row = store.db
    .query("SELECT digest FROM transcript_cursors WHERE key = ?")
    .get(source.key) as { digest: string };

  return JSON.parse(row.digest) as Digest;
}

function saveCursor(store: Store, key: string, cursor: Cursor): void {
  store.db.run(
    `INSERT INTO transcript_cursors
       (key, path, head, generation, series, chunk, line, offset, withheld, digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET path = excluded.path, head = excluded.head,
       generation = excluded.generation, series = excluded.series, chunk = excluded.chunk, line = excluded.line,
       offset = excluded.offset, withheld = excluded.withheld, digest = excluded.digest`,
    [
      key,
      cursor.path,
      cursor.head,
      cursor.generation,
      cursor.series,
      cursor.chunk,
      cursor.line,
      cursor.offset,
      cursor.withheld,
      JSON.stringify(cursor.digest),
    ],
  );
}

function moveCursor(store: Store, key: string, path: string): void {
  store.db.run("UPDATE transcript_cursors SET path = ? WHERE key = ?", [path, key]);
}

function localBlob(store: Store, digest: string, bytes: Uint8Array): string {
  const locator = locatorOf(store, digest);
  store.db.run("INSERT OR IGNORE INTO blobs (sha256, locator, bytes) VALUES (?, ?, ?)", [
    digest,
    locator,
    bytes,
  ]);

  return locator;
}

const HEAD_BLOCK = 64 * 1024;

function resumable(known: Position | undefined, source: Source, size: number): known is Position {
  if (known === undefined) return false;
  const followed = known.path === source.path || source.vacated.includes(known.path);
  return followed && known.generation === source.generation && known.offset <= size;
}

function cursorFor(
  store: Store,
  source: Source,
  head: string,
  size: number,
): { position: Position; resumed: boolean; moved: boolean } {
  const known = positionOf(store, source.key);
  if (resumable(known, source, size) && known.head === head) {
    const moved = known.path !== source.path;
    return { position: { ...known, path: source.path }, resumed: true, moved };
  }

  const position = {
    path: source.path,
    head,
    generation: source.generation,
    series: known === undefined ? 0 : known.series + 1,
    chunk: 0,
    line: 0,
    offset: 0,
    withheld: known?.withheld ?? 0,
  };

  return { position, resumed: false, moved: false };
}

const UNKNOWN = Number.NEGATIVE_INFINITY;
function recordedTime(raw: Buffer): number | undefined {
  if (raw.length >= BLOB_MAX) return UNKNOWN;
  return parseTimestamp(parsed(raw)?.timestamp) ?? undefined;
}

function* linesBefore(
  path: string,
  offset: number,
  floor: number,
  late: () => boolean,
): Generator<Buffer> {
  const fd = openSync(path, "r");
  try {
    let tail: Buffer[] = [];
    for (let at = offset - 1; at > floor;) {
      if (late()) throw new Spent();

      const start = Math.max(floor, at - HEAD_BLOCK);
      const block = Buffer.alloc(at - start);
      readBytes(fd, block, 0, block.length, start);

      let stop = block.length;
      while (stop > 0) {
        const cut = block.lastIndexOf(NEWLINE, stop - 1);
        if (cut === -1) break;

        yield Buffer.concat([block.subarray(cut + 1, stop), ...tail]);
        tail = [];
        stop = cut;
      }

      tail.unshift(block.subarray(0, stop));
      at = start;
    }

    if (offset > 0 && floor === 0) yield Buffer.concat(tail);
  } finally {
    closeSync(fd);
  }
}

function timeBefore(path: string, offset: number, late: () => boolean): number {
  const floor = Math.max(0, offset - BLOB_MAX);
  try {
    for (const line of linesBefore(path, offset, floor, late)) {
      const time = recordedTime(line);
      if (time !== undefined) return time;
    }
  } catch (error) {
    if (!(error instanceof Spent)) throw error;
  }

  return UNKNOWN;
}

function* unjudged(path: string, from: number, size: number): Generator<Judged> {
  for (const [raw, end] of lines(path, from, size)) yield [raw, end, false];
}

type Reach = { from: number; size: number; late: () => boolean; mtime: number };

type After = { time: number | undefined; through: number; unknown: boolean };

function timeAfter(path: string, from: number, size: number, late: () => boolean): After {
  const limit = Math.min(size, from + BLOB_MAX);

  let unknown = false;
  let through = from;
  for (const [raw, end] of lines(path, from, limit)) {
    if (late()) return { time: undefined, through, unknown: true };

    const time = recordedTime(raw);
    if (time !== undefined && time !== UNKNOWN) return { time, through, unknown };

    unknown ||= time === UNKNOWN;
    through = end;
  }

  return { time: undefined, through, unknown: unknown || limit < size };
}

type Run = { through: number; withheld: boolean };

function untimedRun(
  source: Source,
  reach: Reach,
  end: number,
  last: number,
  overlaps: (from: number, to: number) => boolean,
): Run {
  const after = timeAfter(source.path, end, reach.size, reach.late);
  const next = after.time ?? Math.max(last, reach.mtime);
  const span = overlaps(Math.min(last, next), Math.max(last, next));
  return { through: after.through, withheld: after.unknown || span };
}

function* judged(source: Source, reach: Reach): Generator<Judged> {
  const overlaps = (from: number, to: number) =>
    from === UNKNOWN ||
    source.windows.some((window) => window.from * 1000 <= to && from <= window.to * 1000);

  let last: number | undefined;
  let run: Run = { through: reach.from, withheld: false };
  for (const [raw, end] of lines(source.path, reach.from, reach.size)) {
    const time = recordedTime(raw);
    if (time !== undefined && time !== UNKNOWN) {
      last = time;
      run = { through: end, withheld: false };
      yield [raw, end, overlaps(time, time)];
      continue;
    }

    if (end <= run.through) {
      yield [raw, end, run.withheld];
      continue;
    }

    last ??= timeBefore(source.path, reach.from, reach.late);
    run =
      time === UNKNOWN || overlaps(last, last)
        ? { through: Number.POSITIVE_INFINITY, withheld: true }
        : untimedRun(source, reach, end, last, overlaps);

    yield [raw, end, run.withheld];
  }
}

function headOf(path: string, size: number, late: () => boolean): string | undefined {
  const hasher = new Bun.CryptoHasher("sha256");
  const buffer = Buffer.alloc(HEAD_BLOCK);
  const fd = openSync(path, "r");
  try {
    for (let at = 0; at < size; at += buffer.length) {
      if (at > 0 && late()) return undefined;

      const read = readBytes(fd, buffer, 0, Math.min(buffer.length, size - at), at);
      const block = buffer.subarray(0, read);
      const end = block.indexOf(NEWLINE);
      if (end !== -1) return hasher.update(block.subarray(0, end)).digest("hex");

      hasher.update(block);
    }

    return undefined;
  } finally {
    closeSync(fd);
  }
}

export type EnvReading = {
  readonly env: NodeJS.ProcessEnv;
  readonly relocations: RelocationRecord;
  readonly toplevels: Map<string, string>;
};

export function envReading(env: NodeJS.ProcessEnv, relocations: RelocationRecord): EnvReading {
  return { env, relocations, toplevels: new Map() };
}

function toplevel(cwd: string, reading: EnvReading): string {
  const known = reading.toplevels.get(cwd);
  if (known !== undefined) return known;

  const { env } = reading;
  const listed = readSync(["git", "rev-parse", "--show-toplevel"], { cwd, env, deadline: 5_000 });
  if (!listed.ok || listed.code !== 0) return cwd;

  const found = listed.stdout.replace(/\n$/u, "") || cwd;
  reading.toplevels.set(cwd, found);
  return found;
}

function nearestSource(cwd: string, reading: EnvReading): string | undefined {
  const sources = reading.relocations.placesOf(cwd).map((each) => each.row.source);
  return sources.reduce<string | undefined>(
    (best, source) => (best === undefined || source.length > best.length ? source : best),
    undefined,
  );
}

export function originOf(cwd: string | null, reading: EnvReading): Origin | undefined {
  if (cwd === null) return undefined;
  const root = existsSync(cwd) ? toplevel(cwd, reading) : (nearestSource(cwd, reading) ?? cwd);
  return { cwd, root, home: reading.env.HOME ?? "" };
}

function checkoutDirectories(db: Database, project: string): string[] {
  if (project === "-") return [];

  const own = db.query("SELECT value FROM meta WHERE key = 'machine'").get() as {
    value: string;
  } | null;

  const path = own && newestFacts({ db, machine: own.value })?.checkouts[project]?.path;
  return path ? [path] : [];
}

function movedDirectories(
  cwd: string | undefined,
  checkout: string | undefined,
  reading: EnvReading,
): string[] {
  const { relocations } = reading;
  const held = cwd === undefined ? [] : relocations.placesOf(cwd);
  const registered = checkout === undefined ? [] : relocations.placesOf(checkout);
  const places = [...held, ...registered].sort((a, b) => (a.row.at ?? 0) - (b.row.at ?? 0));
  return places.flatMap(({ place }) =>
    existsSync(place) ? [place, toplevel(place, reading)] : [],
  );
}

export function sessionSecrets(
  db: Database,
  origin: Origin | undefined,
  project: () => string,
  reading: EnvReading,
): string[] {
  const live = origin !== undefined && existsSync(origin.cwd);
  const today = live ? [origin.cwd, origin.root] : checkoutDirectories(db, project());

  const checkout = live ? undefined : today[0];
  const moved = movedDirectories(origin?.cwd, checkout, reading);
  return envSecrets([...new Set([...today, ...moved])]);
}

class Chunker {
  made = 0;
  withheld = 0;
  refused: Unfit | undefined;

  #read = 0;
  #produced = 0;

  constructor(
    readonly store: Store,
    readonly reading: EnvReading,
    readonly limits: ChunkLimits,
  ) {}

  readonly #late = (): boolean => (this.limits.now ?? Date.now)() > this.limits.deadline;

  spend(bytes: number): void {
    this.#read += bytes;
    if (this.#late()) throw new Spent();
  }

  full(): void {
    const blind = this.limits.blind ?? Number.POSITIVE_INFINITY;
    const late = this.#late();
    if (late || this.#read >= this.limits.bytes || this.#produced >= blind) throw new Spent();
  }

  run(source: Source): void {
    this.full();

    let info;
    try {
      info = statSync(source.path);
    } catch {
      return;
    }

    const head = firstLine(source.path, info.size);
    if (head === null) return;

    const { position, resumed, moved } = cursorFor(this.store, source, sha256(head), info.size);
    if (moved) write(this.store, () => moveCursor(this.store, source.key, position.path));
    if (position.offset >= info.size) return;

    const cursor = { ...position, digest: digestFor(this.store, source, resumed) };

    const origin = originOf(source.cwd, this.reading);
    const secrets = sessionSecrets(this.store.db, origin, () => source.project, this.reading);
    const upload = uploads(source.policy);
    const isIdle = () => Date.now() - info.mtimeMs >= IDLE_MS;
    const reach = {
      from: cursor.offset,
      size: info.size,
      late: this.#late,
      mtime: info.mtimeMs * 1000,
    };

    const read =
      upload && source.windows.length > 0
        ? judged(source, reach)
        : unjudged(source.path, cursor.offset, info.size);

    let pending: Pending | undefined;
    let hidden: Hidden | undefined;
    let line = cursor.line;
    let offset = cursor.offset;
    for (const [raw, end, inside] of read) {
      line++;

      if (inside) {
        this.#read += raw.length + 1;

        if (pending !== undefined)
          this.close(source, cursor, pending, { last: line - 1, offset, origin, secrets });

        pending = undefined;
        hidden = { start: hidden?.start ?? offset, last: line, offset: end };
        offset = end;

        const late = this.#late();
        if (!late && hidden.offset - hidden.start < CHUNK_SIZE) continue;

        this.withhold(source, cursor, hidden.last, hidden.offset);
        hidden = undefined;
        continue;
      }

      if (hidden !== undefined) this.withhold(source, cursor, hidden.last, hidden.offset);
      hidden = undefined;

      if (raw.length + 1 > BLOB_MAX) {
        if (pending !== undefined)
          this.close(source, cursor, pending, { last: line - 1, offset, origin, secrets });

        pending = undefined;
        this.withhold(source, cursor, line, end);
        offset = end;
        continue;
      }

      this.spend(raw.length + 1);

      const text =
        source.policy === "redacted" ? Buffer.from(redact(raw.toString("utf8"), secrets)) : raw;

      const size = text.length + 1;
      if (pending !== undefined && (size > BLOB_MAX || pending.bytes + size > CHUNK_SIZE)) {
        this.close(source, cursor, pending, { last: line - 1, offset, origin, secrets });
        pending = undefined;
      }

      if (size > BLOB_MAX) {
        this.withhold(source, cursor, line, end);
        offset = end;
        continue;
      }

      if (upload) {
        const record = parsed(raw);
        if (record !== null) foldDigest(cursor.digest, record, secrets);
      }

      pending ??= { lines: [], bytes: 0, first: line };
      pending.lines.push(text, NEWLINE);
      pending.bytes += size;
      offset = end;
      if (pending.bytes < CHUNK_SIZE) continue;

      this.close(source, cursor, pending, { last: line, offset, origin, secrets });
      pending = undefined;
    }

    if (hidden !== undefined) this.withhold(source, cursor, hidden.last, hidden.offset);

    if (pending !== undefined && (isIdle() || !upload))
      this.close(source, cursor, pending, { last: line, offset, origin, secrets });
  }

  withhold(source: Source, cursor: Cursor, line: number, offset: number): void {
    cursor.chunk = afterWithheld(cursor.chunk);
    cursor.line = line;
    cursor.offset = offset;
    cursor.withheld++;

    write(this.store, () => saveCursor(this.store, source.key, cursor));
    this.withheld++;
    this.full();
  }

  close(source: Source, cursor: Cursor, pending: Pending, end: End): void {
    if (!uploads(source.policy)) {
      this.withhold(source, cursor, end.last, end.offset);
      return;
    }

    const { chunk } = cursor;
    const bytes = Buffer.concat(pending.lines);
    const digest = bounded(digestText(cursor.digest, end.secrets));
    const size = compressed(bytes).length + compressed(digest).length;
    const produced = this.#produced + size + (this.limits.perChunk ?? 0);
    if (this.limits.room !== undefined && produced > this.limits.room()) {
      this.refused = { id: `${source.key}@${cursor.offset}`, size };
      throw new Spent();
    }

    this.#produced = produced;
    const chunkSha = sha256(bytes);
    const digestSha = sha256(digest);

    cursor.chunk++;
    cursor.line = end.last;
    cursor.offset = end.offset;

    write(this.store, () => {
      const record: TranscriptRecord = {
        host: source.host,
        session: source.session,
        series: cursor.series,
        chunk,
        first: pending.first,
        last: end.last,
        sha256: chunkSha,
        blob: localBlob(this.store, chunkSha, bytes),
        bytes: bytes.length,
        policy: source.policy,
        rules: RULES_SHA256,
        digest: digestSha,
        digestBlob: localBlob(this.store, digestSha, digest),
        ...(chunk === 0 && end.origin !== undefined ? end.origin : {}),
      };

      appendEvent(this.store, {
        kind: "stored",
        type: TRANSCRIPT_EVENT,
        at: Date.now(),
        project: source.project,
        plan: source.plan,
        payload: record,
      });

      saveCursor(this.store, source.key, cursor);
    });

    this.made++;
    this.full();
  }
}

export function chunkTranscripts(
  store: Store,
  root: string,
  env: NodeJS.ProcessEnv,
  limits: ChunkLimits,
  relocations = relocationRecord(root),
): Chunked {
  const chunker = new Chunker(store, envReading(env, relocations), limits);
  try {
    for (const source of sources(store, root)) chunker.run(source);
  } catch (error) {
    if (!(error instanceof Spent)) throw error;
  }

  return { made: chunker.made, withheld: chunker.withheld, refused: chunker.refused };
}

export function passOver(
  store: Store,
  root: string,
  project: string,
  commit: (save: () => void) => void,
): void {
  for (const source of sources(store, root)) {
    if (!source.projects.has(project)) continue;

    let info;
    try {
      info = statSync(source.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    const head = firstLine(source.path, info.size);
    if (head === null) continue;

    const { position, resumed, moved } = cursorFor(store, source, sha256(head), info.size);
    const end = lineEnd(source.path, position.offset, info.size, () => false);
    if (end === position.offset) {
      if (moved) commit(() => moveCursor(store, source.key, position.path));
      continue;
    }

    let passed = 0;
    let reached = position.offset;
    for (const [, at] of lines(source.path, position.offset, end)) {
      passed++;
      reached = at;
    }

    const passedOver = {
      ...position,
      chunk: afterWithheld(position.chunk),
      line: position.line + passed,
      offset: reached,
      withheld: position.withheld + 1,
      digest: digestFor(store, source, resumed),
    };

    commit(() => saveCursor(store, source.key, passedOver));
  }
}

function lineEnd(path: string, from: number, size: number, late: () => boolean): number {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BLOCK);
    for (let end = size; end > from; end -= buffer.length) {
      if (end < size && late()) return end;

      const start = Math.max(from, end - buffer.length);
      const read = readBytes(fd, buffer, 0, end - start, start);
      const at = buffer.subarray(0, read).lastIndexOf(NEWLINE);
      if (at !== -1) return start + at + 1;
    }

    return from;
  } finally {
    closeSync(fd);
  }
}

export function uncutBytes(
  store: Store,
  root: string,
  until = Number.POSITIVE_INFINITY,
  now = Date.now,
): number {
  const late = () => now() > until;

  let total = 0;
  for (const source of sources(store, root)) {
    if (!uploads(source.policy)) continue;

    let info;
    try {
      info = statSync(source.path);
    } catch {
      continue;
    }

    const known = positionOf(store, source.key);
    const resumes =
      resumable(known, source, info.size) &&
      (known.path === source.path || known.head === headOf(source.path, info.size, late));

    const offset = resumes ? known.offset : 0;
    const left = lineEnd(source.path, offset, info.size, late) - offset;
    const idle = Date.now() - info.mtimeMs >= IDLE_MS;
    if (idle || left >= CHUNK_SIZE) total += left;
  }

  return total;
}
