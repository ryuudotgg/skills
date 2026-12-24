import { hex, ISSUE_CLOSED, ISSUE_FILED, ISSUE_LINK, type Membership } from "@renga/core";
import { appendEvent, metaValue, RECORDED_HERE, setMeta, write, type Store } from "./store.ts";
import { commitEvents } from "./commit.ts";
import { compressed } from "./compressed.ts";
import { EVENT_COLUMNS, eventRecord, type EventRow } from "./copies.ts";
import {
  authoredHash,
  FIRST_PREVIOUS,
  indexRevision,
  setSyncMeta,
  touchViews,
  syncMeta,
  type AuthoredEvent,
  type RemoteRecord,
} from "./sync.ts";

export type Unsealed = { readonly seq: number; readonly record: RemoteRecord };

export type Sealed = AuthoredEvent & { readonly seq: number };

export type Tail = { readonly sequence: number; readonly hash: string };

export type Held = { readonly devices: readonly string[]; readonly through: number };

type StoredHeld = {
  readonly device?: string;
  readonly devices?: readonly string[];
  readonly through: number;
};

export type Stopped = { readonly device: string; readonly reason: string };

export type Counts = {
  readonly queue: number;
  readonly quarantined: number;
  readonly fetching: number;
  readonly history: number;
  readonly conflicts: number;
  readonly transcripts: { readonly pending: number; readonly withheld: number };
};

const KEYS = {
  seen: "hub_seen",
  held: "hub_held",
  stopped: "hub_stopped",
  synced: "hub_synced",
  drained: "hub_drained",
  reconciled: "hub_reconciled",
  reconcile: "hub_reconcile",
  rechecked: "hub_rechecked",
  retried: "hub_retried",
  rate: "hub_rate",
  stuck: "hub_stuck",
} as const;

type Key = keyof typeof KEYS;

const UNSENT =
  "author IS NULL AND quarantined IS NULL AND withheld IS NULL AND type <> 'copy-conflict'";

function readMeta(store: Store, key: Key): string | undefined {
  return metaValue(store.db, KEYS[key]);
}

function writeMeta(store: Store, key: Key, value: string | undefined): void {
  setMeta(store.db, KEYS[key], value);
}

function json<T>(store: Store, key: Key): T | undefined {
  const value = readMeta(store, key);
  return value === undefined ? undefined : (JSON.parse(value) as T);
}

export function seen(store: Store): number {
  return Number(readMeta(store, "seen") ?? 0);
}

export function markSeen(store: Store, length: number): void {
  write(store, () => writeMeta(store, "seen", String(length)));
}

export function held(store: Store): Held | undefined {
  const mark = json<StoredHeld>(store, "held");
  if (mark === undefined) return undefined;

  const devices = mark.devices ?? (mark.device === undefined ? [] : [mark.device]);
  return { devices, through: mark.through };
}

export function isHeld(mark: Held | undefined, device: string | undefined): boolean {
  return device !== undefined && mark !== undefined && mark.devices.includes(device);
}

function writeHeld(store: Store, mark: Held | undefined): void {
  writeMeta(store, "held", mark && JSON.stringify(mark));
}

export function hold(store: Store, device: string): void {
  write(store, () => {
    const { through } = store.db
      .query("SELECT coalesce(max(seq), 0) AS through FROM events")
      .get() as {
      through: number;
    };

    const devices = held(store)?.devices ?? [];
    const marked = devices.includes(device) ? devices : [...devices, device];
    writeHeld(store, { devices: marked, through });
  });
}

export function release(store: Store, device: string): void {
  write(store, () => {
    const mark = held(store);
    if (mark === undefined) return;

    const devices = mark.devices.filter((marked) => marked !== device);
    writeHeld(store, devices.length === 0 ? undefined : { devices, through: mark.through });
  });
}

export function stopped(store: Store): Stopped | undefined {
  return json<Stopped>(store, "stopped");
}

export function stop(store: Store, stop: Stopped | undefined): void {
  write(store, () => writeMeta(store, "stopped", stop && JSON.stringify(stop)));
}

export function markDrained(store: Store, at: string): void {
  write(store, () => writeMeta(store, "drained", at));
}

export function lastSync(store: Store): string | undefined {
  return readMeta(store, "synced");
}

export type StuckItem = { readonly kind: string; readonly id: string; readonly size: number };

export function stuckItem(store: Store): StuckItem | undefined {
  return json<StuckItem>(store, "stuck");
}

export function setStuckItem(store: Store, item: StuckItem | undefined): void {
  write(store, () => writeMeta(store, "stuck", item && JSON.stringify(item)));
}

const RATE_LASTS = 24 * 60 * 60 * 1000;
export type Pace = { readonly rate: number; readonly slack: number };

export function savedPace(store: Store, now = Date.now()): Pace | undefined {
  const saved = json<{ rate?: unknown; slack?: unknown; at?: unknown }>(store, "rate");
  const { rate, slack, at } = saved ?? {};
  if (typeof rate !== "number" || typeof at !== "number") return undefined;
  if (!(rate > 0) || now - at >= RATE_LASTS) return undefined;
  return { rate, slack: typeof slack === "number" && slack > 0 ? slack : 0 };
}

export function forgetPace(store: Store): void {
  write(store, () => writeMeta(store, "rate", undefined));
}

const PROBE_SMALLEST = 64 * 1024;

const PROBE_LARGEST = 1024 * 1024;
export function sentBlob(store: Store, device: string): QueuedBlob | undefined {
  const { pushed } = syncMeta(store);
  const sent = `SELECT id FROM events WHERE author = $device AND sequence <= $pushed
    AND quarantined IS NULL AND withheld IS NULL`;

  const row = store.db
    .query(
      `SELECT sha256, locator, bytes FROM blobs
       WHERE length(bytes) BETWEEN $smallest AND $largest
         AND sha256 NOT IN (SELECT sha256 FROM blob_uploads)
         AND locator NOT IN (SELECT locator FROM blob_deletes)
         AND locator NOT IN (${DELETED_LOCATORS})
         AND sha256 IN (
           SELECT sha256 FROM file_chunks WHERE event IN (${sent})
           UNION SELECT sha256 FROM revisions WHERE event IN (${sent}))
       ORDER BY length(bytes) DESC LIMIT 1`,
    )
    .get({
      $device: device,
      $pushed: pushed,
      $smallest: PROBE_SMALLEST,
      $largest: PROBE_LARGEST,
    }) as { sha256: string; locator: string; bytes: Uint8Array } | null;

  return row === null
    ? undefined
    : { sha256: row.sha256, locator: row.locator, plain: new Uint8Array(row.bytes) };
}

export function savePace(store: Store, pace: Pace): void {
  write(store, () => writeMeta(store, "rate", JSON.stringify({ ...pace, at: Date.now() })));
}

export function reconciledAt(store: Store): string | undefined {
  return readMeta(store, "reconciled");
}

export type Reconcile = {
  readonly incarnation: string;
  readonly heads?: Record<string, number>;
  readonly phase?: "pull";
};

export function reconciling(store: Store): Reconcile | undefined {
  return json<Reconcile>(store, "reconcile");
}

export function setReconcilingIn(store: Store, state: Reconcile | undefined): void {
  writeMeta(store, "reconcile", state && JSON.stringify(state));
}

export function setReconciling(store: Store, state: Reconcile | undefined): void {
  write(store, () => setReconcilingIn(store, state));
}

export function finishSync(store: Store, at: string, reconciled: boolean): void {
  write(store, () => {
    writeMeta(store, "synced", at);

    if (reconciled) {
      writeMeta(store, "reconciled", at);
      writeMeta(store, "reconcile", undefined);
    }
  });
}

type SeqRow = EventRow & { seq: number };

const RECORD_COLUMNS = `seq, ${EVENT_COLUMNS}`;

function recordOf(row: SeqRow): Unsealed {
  const { seq, ...fields } = row;
  return { seq, record: eventRecord(fields) };
}

export function unsealed(store: Store, device: string, limit: number): Unsealed[] {
  const rows = store.db
    .query(
      `SELECT ${RECORD_COLUMNS} FROM events
       WHERE ${UNSENT} AND seq > ?
       ORDER BY seq LIMIT ?`,
    )
    .all(unsealedThrough(store, device), limit) as SeqRow[];

  return rows.map(recordOf);
}

export function tailOf(store: Store, device: string): Tail | undefined {
  const row = store.db
    .query(
      `SELECT id, author, sequence, previous, envelope FROM events
       WHERE author = ? AND quarantined IS NULL ORDER BY sequence DESC LIMIT 1`,
    )
    .get(device) as Omit<AuthoredEvent, "signature"> | null;

  return row === null ? undefined : { sequence: row.sequence, hash: authoredHash(row) };
}

export function previousOf(tail: Tail | undefined): string {
  return tail?.hash ?? FIRST_PREVIOUS;
}

const TRANSCRIPT_DIGESTS = `SELECT value FROM events e, json_each(json_array(
    json_extract(e.payload, '$.sha256'), json_extract(e.payload, '$.digest')))`;

export function storeSealed(store: Store, sealed: readonly Sealed[]): void {
  write(store, () => {
    for (const event of sealed) {
      store.db.run(
        `UPDATE events SET author = ?, sequence = ?, previous = ?, signature = ?, envelope = ?
         WHERE seq = ? AND author IS NULL`,
        [event.author, event.sequence, event.previous, event.signature, event.envelope, event.seq],
      );

      const referenced = store.db
        .query(
          `SELECT r.sha256 FROM revisions r JOIN events e ON e.id = r.event
           WHERE e.seq = ? AND e.type = 'revision'
           UNION
           SELECT c.sha256 FROM file_chunks c JOIN events e ON e.id = c.event
           WHERE e.seq = ? AND e.type = 'revision'
           UNION
           ${TRANSCRIPT_DIGESTS} WHERE e.seq = ? AND e.type = 'transcript'`,
        )
        .all(event.seq, event.seq, event.seq) as { sha256: string }[];

      for (const { sha256 } of referenced)
        store.db.run("INSERT OR IGNORE INTO blob_uploads (sha256, queued) VALUES (?, ?)", [
          sha256,
          Date.now(),
        ]);
    }
  });
}

const TRANSCRIPT_BLOBS = `${TRANSCRIPT_DIGESTS}
  WHERE e.type = 'transcript' AND e.quarantined IS NULL`;

function dropUploads(store: Store, digests: readonly string[]): void {
  store.db.run(
    `DELETE FROM blob_uploads WHERE sha256 IN (SELECT value FROM json_each(?))
       AND sha256 NOT IN (${TRANSCRIPT_BLOBS} AND e.author IS NOT NULL AND e.withheld IS NULL)
       AND sha256 NOT IN (SELECT sha256 FROM revisions UNION SELECT sha256 FROM file_chunks)`,
    [JSON.stringify(digests)],
  );
}

export function dropUnsentUploads(store: Store): void {
  const unsent = store.db
    .query(`${TRANSCRIPT_BLOBS} AND (e.author IS NULL OR e.withheld = 1)`)
    .all() as { value: string }[];

  if (unsent.length > 0)
    dropUploads(
      store,
      unsent.map((row) => row.value),
    );
}

export function withhold(store: Store, seqs: readonly number[]): void {
  write(store, () => {
    store.db.run("UPDATE events SET withheld = 1 WHERE seq IN (SELECT value FROM json_each(?))", [
      JSON.stringify(seqs),
    ]);

    dropUnsentUploads(store);
  });
}

export type SealedRecord = {
  readonly sequence: number;
  readonly project: string;
  readonly type: string;
  payload: unknown;
};

export function sealedRecords(
  store: Store,
  device: string,
  types: readonly string[],
): SealedRecord[] {
  const rows = store.db
    .query(
      `SELECT sequence, project, type, payload FROM events
       WHERE author = ? AND sequence > ? AND quarantined IS NULL
         AND type IN (SELECT value FROM json_each(?)) ORDER BY sequence`,
    )
    .all(device, syncMeta(store).pushed, JSON.stringify(types)) as {
    sequence: number;
    project: string;
    type: string;
    payload: string;
  }[];

  return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
}

export function acknowledge(store: Store, sequence: number): void {
  write(store, () => setSyncMeta(store, { pushed: sequence }));
}

export function unsealAfter(store: Store, device: string, after: number): void {
  write(store, () => {
    store.db.run(
      `UPDATE events SET author = NULL, sequence = NULL, previous = NULL, signature = NULL,
         envelope = NULL
       WHERE author = ? AND sequence > ? AND quarantined IS NULL`,
      [device, after],
    );

    setSyncMeta(store, { pushed: after });
  });
}

export type QueuedBlob = {
  readonly sha256: string;
  readonly locator: string;
  readonly plain: Uint8Array;
};

const COMPRESSED_BLOBS = `${TRANSCRIPT_BLOBS}
  EXCEPT SELECT sha256 FROM revisions EXCEPT SELECT sha256 FROM file_chunks`;

type Stored = { sha256: string; locator: string; bytes: Uint8Array; transcript: boolean };

function outgoing(stored: Stored): QueuedBlob {
  const bytes = new Uint8Array(stored.bytes);
  const plain = stored.transcript ? compressed(bytes) : bytes;
  return { sha256: stored.sha256, locator: stored.locator, plain };
}

export function queuedUploads(
  store: Store,
  limit: number,
  bytes: number,
  held: readonly string[] = [],
  largest = Number.MAX_SAFE_INTEGER,
): QueuedBlob[] {
  const rows = store.db
    .query(
      `SELECT picked.sha256, b.locator, b.bytes, picked.sha256 IN (${COMPRESSED_BLOBS}) AS transcript
       FROM (
         SELECT u.sha256, u.queued,
           sum(coalesce(length(b.bytes), 0)) OVER (ORDER BY u.queued, u.sha256) AS running,
           coalesce(length(b.bytes), 0) AS size
         FROM blob_uploads u LEFT JOIN blobs b ON b.sha256 = u.sha256
         WHERE u.sha256 NOT IN (SELECT value FROM json_each(?))
           AND coalesce(length(b.bytes), 0) <= ?
       ) picked LEFT JOIN blobs b ON b.sha256 = picked.sha256
       WHERE picked.running - picked.size < ? ORDER BY picked.queued, picked.sha256 LIMIT ?`,
    )
    .all(JSON.stringify(held), largest, bytes, limit) as {
    sha256: string;
    locator: string | null;
    bytes: Uint8Array | null;
    transcript: number;
  }[];

  const missing = rows.filter((row) => row.bytes === null).map((row) => row.sha256);
  if (missing.length > 0) uploaded(store, missing);

  return rows.flatMap(({ sha256, locator, bytes, transcript }) =>
    locator === null || bytes === null
      ? []
      : [outgoing({ sha256, locator, bytes, transcript: transcript === 1 })],
  );
}

type Located = { readonly sha256: string; readonly locator: string };

export function uploadLocators(store: Store, limit: number): Located[] {
  return store.db
    .query(
      `SELECT u.sha256, b.locator FROM blob_uploads u JOIN blobs b ON b.sha256 = u.sha256
       ORDER BY u.queued, u.sha256 LIMIT ?`,
    )
    .all(limit) as Located[];
}

export function uploaded(store: Store, digests: readonly string[]): void {
  write(store, () =>
    store.db.run("DELETE FROM blob_uploads WHERE sha256 IN (SELECT value FROM json_each(?))", [
      JSON.stringify(digests),
    ]),
  );
}

const DELETED_LOCATORS = `SELECT json_extract(payload, '$.blob') FROM events
  WHERE type = 'blob-deleted' AND quarantined IS NULL`;

export type Tombstone = { readonly locator: string; readonly event: string };

function queueDeletion(store: Store, deletion: Tombstone): void {
  store.db.run("INSERT OR IGNORE INTO blob_deletes (event, locator) VALUES (?, ?)", [
    deletion.event,
    deletion.locator,
  ]);
}

export function deletedAmong(store: Store, locators: Iterable<string>): Set<string> {
  const rows = store.db
    .query(`SELECT value AS locator FROM json_each(?) WHERE value IN (${DELETED_LOCATORS})`)
    .all(JSON.stringify([...locators])) as { locator: string }[];

  return new Set(rows.map((row) => row.locator));
}

export function tombstone(
  store: Store,
  project: string,
  locators: Iterable<string>,
  live: readonly string[] = [],
): string[] {
  const wanted = new Set(locators);
  for (const locator of live) wanted.delete(locator);

  const deleted = deletedAmong(store, wanted);
  const authored: string[] = [];
  for (const locator of wanted) {
    if (deleted.has(locator)) continue;

    const event = appendEvent(store, {
      kind: "stored",
      type: "blob-deleted",
      at: Date.now(),
      project,
      plan: "-",
      payload: { blob: locator },
    });

    queueDeletion(store, { locator, event });
    authored.push(locator);
  }

  return authored;
}

export type PendingDeletion = Tombstone & { readonly own: boolean };

export function pendingDeletions(store: Store, device: string): PendingDeletion[] {
  const rows = store.db
    .query(
      `SELECT d.locator, d.event, e.author = ? AS own FROM blob_deletes d
       JOIN events e ON e.id = d.event
       WHERE e.quarantined IS NULL AND e.author IS NOT NULL
         AND (e.author <> ? OR e.sequence <= ?)
       ORDER BY e.author, e.sequence`,
    )
    .all(device, device, syncMeta(store).pushed) as (Tombstone & { own: number })[];

  return rows.map((row) => ({ ...row, own: row.own === 1 }));
}

export function acknowledged(store: Store, event: string): boolean {
  const { device, pushed } = syncMeta(store);
  const found = store.db
    .query(
      "SELECT 1 FROM events WHERE id = ? AND author = ? AND sequence <= ? AND quarantined IS NULL",
    )
    .get(event, device ?? "", pushed);

  return found !== null;
}

export function deletionSent(store: Store, event: string): void {
  write(store, () => store.db.run("DELETE FROM blob_deletes WHERE event = ?", [event]));
}

export function tombstones(store: Store): Tombstone[] {
  return store.db
    .query(
      `SELECT json_extract(payload, '$.blob') AS locator, id AS event FROM events
       WHERE type = 'blob-deleted' AND quarantined IS NULL AND author IS NOT NULL
       ORDER BY locator`,
    )
    .all() as Tombstone[];
}

export function recheckedFiles(store: Store): boolean {
  return readMeta(store, "rechecked") !== undefined;
}

export function markRecheckedFiles(store: Store): void {
  write(store, () => writeMeta(store, "rechecked", "1"));
}

function authoredOf<T extends AuthoredEvent>(row: T): T {
  return {
    ...row,
    signature: new Uint8Array(row.signature),
    envelope: new Uint8Array(row.envelope),
  };
}

export function malformedFileEvents(store: Store): AuthoredEvent[] {
  const rows = store.db
    .query(
      `SELECT id, author, sequence, previous, signature, envelope FROM events
       WHERE quarantined = 'malformed' AND type IN ('revision', 'blob-deleted')
         AND envelope IS NOT NULL AND id NOT LIKE '%/superseded/%'
       ORDER BY author, sequence`,
    )
    .all() as AuthoredEvent[];

  return rows.map(authoredOf);
}

export type Retried = {
  readonly length: number;
  readonly epoch: number;
  readonly after?: number;
};

export function retriedUnder(store: Store): Retried | undefined {
  return json<Retried>(store, "retried");
}

export function markRetried(store: Store, { length, epoch, after }: Retried): void {
  write(store, () => writeMeta(store, "retried", JSON.stringify({ length, epoch, after })));
}

export function unopenedEvents(store: Store, after: number, limit: number): Sealed[] {
  const rows = store.db
    .query(
      `SELECT seq, id, author, sequence, previous, signature, envelope FROM events
       WHERE quarantined = 'signature' AND envelope IS NOT NULL
         AND id NOT LIKE '%/superseded/%' AND seq > ?
       ORDER BY seq LIMIT ?`,
    )
    .all(after, limit) as Sealed[];

  return rows.map(authoredOf);
}

export type Fetch = { readonly sha256: string; readonly locator: string; readonly event: string };

const FETCHES = `blob_fetches f LEFT JOIN (
    SELECT sha256, locator, event FROM (
      SELECT r.sha256, r.locator, r.event FROM revisions r
      JOIN events e ON e.id = r.event AND e.quarantined IS NULL
      UNION ALL
      SELECT c.sha256, c.locator, c.event FROM file_chunks c
      JOIN events e ON e.id = c.event AND e.quarantined IS NULL
    ) WHERE locator NOT IN (${DELETED_LOCATORS}) GROUP BY sha256, locator
  ) live ON live.sha256 = f.sha256`;

export function queuedFetches(
  store: Store,
  limit: number,
  absent: readonly string[] = [],
): Fetch[] {
  return store.db
    .query(
      `SELECT f.sha256, coalesce(live.locator, f.locator) AS locator,
         coalesce(live.event, f.event) AS event
       FROM ${FETCHES}
       WHERE coalesce(live.locator, f.locator) NOT IN (SELECT value FROM json_each(?))
       GROUP BY f.sha256 ORDER BY f.attempts, f.queued, f.sha256 LIMIT ?`,
    )
    .all(JSON.stringify(absent), limit) as Fetch[];
}

export function missedFetches(store: Store): Located[] {
  return store.db
    .query(
      `SELECT f.sha256, coalesce(live.locator, f.locator) AS locator FROM ${FETCHES}
       WHERE f.attempts > 0 ORDER BY f.attempts, f.queued, f.sha256`,
    )
    .all() as Located[];
}

export function fetchFailed(store: Store, digests: readonly string[]): void {
  write(store, () =>
    store.db.run(
      "UPDATE blob_fetches SET attempts = attempts + 1 WHERE sha256 IN (SELECT value FROM json_each(?))",
      [JSON.stringify(digests)],
    ),
  );
}

export type Reference = {
  readonly sha256: string;
  readonly locator: string;
  readonly transcript: boolean;
};

const SENT_TRANSCRIPTS =
  "type = 'transcript' AND author IS NOT NULL AND quarantined IS NULL AND withheld IS NULL";

export function referencedLocators(store: Store): Reference[] {
  const rows = store.db
    .query(
      `SELECT DISTINCT sha256, locator, sha256 IN (${COMPRESSED_BLOBS}) AS transcript FROM (
         SELECT r.sha256, r.locator FROM revisions r
         JOIN events e ON e.id = r.event AND e.quarantined IS NULL
         UNION ALL
         SELECT c.sha256, c.locator FROM file_chunks c
         JOIN events e ON e.id = c.event AND e.quarantined IS NULL
         UNION ALL
         SELECT json_extract(payload, '$.sha256'), json_extract(payload, '$.blob') FROM events
         WHERE ${SENT_TRANSCRIPTS}
         UNION ALL
         SELECT json_extract(payload, '$.digest'), json_extract(payload, '$.digestBlob') FROM events
         WHERE ${SENT_TRANSCRIPTS}
       ) refs
       WHERE EXISTS (SELECT 1 FROM blobs b WHERE b.sha256 = refs.sha256)
         AND locator NOT IN (${DELETED_LOCATORS})
       ORDER BY locator`,
    )
    .all() as { sha256: string; locator: string; transcript: number }[];

  return rows.map((row) => ({ ...row, transcript: row.transcript === 1 }));
}

export function blobFor(store: Store, reference: Reference): QueuedBlob | undefined {
  const row = store.db.query("SELECT bytes FROM blobs WHERE sha256 = ?").get(reference.sha256) as {
    bytes: Uint8Array;
  } | null;

  return row === null ? undefined : outgoing({ ...reference, bytes: row.bytes });
}

export function staleCutoffs(store: Store, membership: Membership): boolean {
  for (const member of membership.devices.values()) {
    const cutoff = member.revoked?.cutoff;
    if (cutoff === undefined) continue;

    const authored = store.db.query("SELECT 1 FROM events WHERE author = ? LIMIT 1").get(member.id);
    if (authored === null) continue;

    const known = store.db
      .query("SELECT sequence, hash FROM cutoffs WHERE author = ?")
      .get(member.id) as { sequence: number; hash: string } | null;

    if (known?.sequence !== cutoff.sequence || known.hash !== hex(cutoff.hash)) return true;
  }

  return false;
}

export function storedEnvelopes(
  store: Store,
  author: string,
  after: number,
  limit: number,
): AuthoredEvent[] {
  const rows = store.db
    .query(
      `SELECT id, author, sequence, previous, signature, envelope FROM events
       WHERE author = ? AND sequence > ? AND quarantined IS NULL AND envelope IS NOT NULL
       ORDER BY sequence LIMIT ?`,
    )
    .all(author, after, limit) as AuthoredEvent[];

  return rows.map(authoredOf);
}

export function storedAuthors(store: Store): string[] {
  const rows = store.db
    .query(
      `SELECT DISTINCT author FROM events
       WHERE author IS NOT NULL AND quarantined IS NULL AND envelope IS NOT NULL ORDER BY author`,
    )
    .all() as { author: string }[];

  return rows.map((row) => row.author);
}

function historyCount(store: Store): number {
  const state = reconciling(store);
  if (state?.heads === undefined) return 0;

  const rows = store.db
    .query(
      `SELECT author, count(*) AS total, sum(sequence <= coalesce(json_extract(?, '$.' || author), 0))
         AS held FROM events
       WHERE author IS NOT NULL AND quarantined IS NULL AND envelope IS NOT NULL GROUP BY author`,
    )
    .all(JSON.stringify(state.heads)) as { total: number; held: number }[];

  return rows.reduce((sum, row) => sum + row.total - row.held, 0);
}

const REVOKED_BY_MARKED = "author IN (SELECT value FROM json_each(?)) AND quarantined = 'revoked'";
export function quarantinedCount(store: Store, device: string | undefined): number {
  const mark = held(store);
  if (mark === undefined) return 0;

  const { outbox } = store.db
    .query(`SELECT count(*) AS outbox FROM events WHERE ${UNSENT} AND seq <= ?`)
    .get(unsealedThrough(store, device, mark)) as { outbox: number };

  const { revoked } = store.db
    .query(`SELECT count(*) AS revoked FROM events WHERE ${REVOKED_BY_MARKED}`)
    .get(JSON.stringify(mark.devices)) as { revoked: number };

  return outbox + revoked;
}

const OPEN_CONFLICTS = `SELECT DISTINCT json_extract(c.payload, '$.path') AS path, c.project, c.plan
  FROM events c
  WHERE c.type = 'copy-conflict' AND c.machine = ? AND c.quarantined IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM revisions r JOIN events e ON e.id = r.event
      WHERE r.path = json_extract(c.payload, '$.path') AND e.seq > c.seq AND ${RECORDED_HERE})
    AND NOT EXISTS (
      SELECT 1 FROM files r JOIN events e ON e.id = r.event
      WHERE r.path = json_extract(c.payload, '$.path') AND e.seq > c.seq AND ${RECORDED_HERE})
    AND NOT EXISTS (
      SELECT 1 FROM landings l
      WHERE l.event = json_extract(c.payload, '$.event') AND l.state = 'landed')`;

export type OpenConflict = {
  readonly path: string;
  readonly project: string;
  readonly plan: string;
};

export function openConflicts(store: Store): OpenConflict[] {
  return store.db
    .query(`SELECT path, project, plan FROM (${OPEN_CONFLICTS}) ORDER BY path`)
    .all(store.machine) as OpenConflict[];
}

export function counts(store: Store, open: readonly OpenConflict[] = openConflicts(store)): Counts {
  const device = syncMeta(store).device;
  const one = (sql: string, ...params: (string | number)[]) =>
    (store.db.query(sql).get(...params) as { n: number }).n;

  const outbox =
    device === undefined
      ? one(`SELECT count(*) AS n FROM events WHERE ${UNSENT}`)
      : toPush(store, device);

  return {
    queue: outbox + one("SELECT count(*) AS n FROM blob_uploads"),
    quarantined: quarantinedCount(store, device),
    fetching: fetchCount(store),
    history: historyCount(store),
    conflicts: open.length,
    transcripts: {
      pending: one(
        `SELECT count(*) AS n FROM events WHERE type = 'transcript' AND (${UNSENT}
           OR (author = ? AND sequence > ? AND quarantined IS NULL)
           OR (author IS NOT NULL AND quarantined IS NULL AND withheld IS NULL
             AND (json_extract(payload, '$.sha256') IN (SELECT sha256 FROM blob_uploads)
               OR json_extract(payload, '$.digest') IN (SELECT sha256 FROM blob_uploads))))`,
        device ?? "",
        syncMeta(store).pushed,
      ),
      withheld:
        one("SELECT coalesce(sum(withheld), 0) AS n FROM transcript_cursors") +
        one("SELECT count(*) AS n FROM events WHERE type = 'transcript' AND withheld = 1"),
    },
  };
}

export function fetchCount(store: Store): number {
  return (store.db.query("SELECT count(*) AS n FROM blob_fetches").get() as { n: number }).n;
}

export type Waiting = { readonly count: number; readonly since: string };

export function waiting(store: Store): Waiting | undefined {
  const { device, pushed } = syncMeta(store);
  if (device === undefined) return undefined;

  const { count, since } = store.db
    .query(
      `SELECT count(*) AS count, min(at) AS since FROM (
         SELECT max(ts, ?1) AS at FROM events WHERE ${UNSENT} AND seq > ?2
         UNION ALL
         SELECT max(ts, ?1) FROM events WHERE author = ?3 AND sequence > ?4 AND quarantined IS NULL
         UNION ALL
         SELECT strftime('%Y-%m-%dT%H:%M:%SZ', queued / 1000, 'unixepoch') FROM blob_uploads)`,
    )
    .get(
      readMeta(store, "drained") ?? lastSync(store) ?? "",
      unsealedThrough(store, device),
      device,
      pushed,
    ) as {
    count: number;
    since: string | null;
  };

  return since === null ? undefined : { count, since };
}

export type Backlog = { readonly events: number; readonly blobs: number };

export function backlog(store: Store, device: string, held: readonly string[]): Backlog {
  const through = unsealedThrough(store, device);
  const unsent = `SELECT id FROM events WHERE ${UNSENT} AND seq > ?`;
  const { n: blobs } = store.db
    .query(
      `SELECT count(*) AS n FROM (
         SELECT sha256 FROM blob_uploads WHERE sha256 NOT IN (SELECT value FROM json_each(?))
         UNION SELECT sha256 FROM revisions WHERE event IN (${unsent} AND type = 'revision')
         UNION SELECT sha256 FROM file_chunks WHERE event IN (${unsent} AND type = 'revision')
         UNION ${TRANSCRIPT_DIGESTS}
           WHERE e.seq IN (SELECT seq FROM events WHERE ${UNSENT} AND seq > ? AND type = 'transcript')
             AND value IS NOT NULL)`,
    )
    .get(JSON.stringify(held), through, through, through) as { n: number };

  return { events: toPush(store, device), blobs };
}

function unsealedThrough(store: Store, device: string | undefined, mark = held(store)): number {
  if (mark === undefined) return 0;
  return device === undefined || isHeld(mark, device) ? Number.MAX_SAFE_INTEGER : mark.through;
}

function toPush(store: Store, device: string): number {
  const one = (sql: string, ...params: (string | number)[]) =>
    (store.db.query(sql).get(...params) as { n: number }).n;

  return (
    one(
      `SELECT count(*) AS n FROM events WHERE ${UNSENT} AND seq > ?`,
      unsealedThrough(store, device),
    ) +
    one(
      `SELECT count(*) AS n FROM events
       WHERE author = ? AND sequence > ? AND quarantined IS NULL`,
      device,
      syncMeta(store).pushed,
    )
  );
}

const REFERENCES: Readonly<Record<string, string>> = {
  revision: "parent",
  [ISSUE_FILED]: "moved",
  [ISSUE_LINK]: "filing",
  [ISSUE_CLOSED]: "filing",
};

function withReference(record: RemoteRecord, copies: ReadonlyMap<string, string>): RemoteRecord {
  const field = REFERENCES[record.type];
  if (field === undefined) return record;

  const payload = record.payload as Record<string, unknown> | null;
  const named = payload?.[field];
  const copy = typeof named === "string" ? copies.get(named) : undefined;
  return copy === undefined ? record : { ...record, payload: { ...payload, [field]: copy } };
}

export async function publishQuarantine(
  root: string,
  local: Store,
  device: string,
): Promise<number> {
  if (held(local) === undefined) return 0;

  return commitEvents(root, (store, touch) => {
    const mark = held(store);
    if (mark === undefined) return 0;

    const count = quarantinedCount(store, device);
    const revoked = store.db
      .query(
        `SELECT ${RECORD_COLUMNS} FROM events
         WHERE ${REVOKED_BY_MARKED} ORDER BY seq`,
      )
      .all(JSON.stringify(mark.devices)) as SeqRow[];

    const copies = new Map<string, string>();
    for (const { record: original } of revoked.map(recordOf)) {
      const copy = Bun.randomUUIDv7("hex", original.wall);
      copies.set(original.id, copy);

      const record = withReference(original, copies);
      store.db.run(
        `INSERT INTO events (id, machine, wall, counter, ts, project, plan, type, legacy, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          copy,
          record.machine,
          record.wall,
          record.counter,
          record.ts,
          record.project,
          record.plan,
          record.type,
          record.legacy ? 1 : 0,
          JSON.stringify(record.payload),
        ],
      );

      indexRevision(store, { ...record, id: copy });
      touchViews(touch, { ...record, id: copy });
    }

    for (const [type, field] of Object.entries(REFERENCES))
      for (const [original, copy] of copies)
        store.db.run(
          `UPDATE events SET payload = json_set(payload, ?1, ?2)
           WHERE author IS NULL AND type = ?3 AND json_extract(payload, ?1) = ?4`,
          [`$.${field}`, copy, type, original],
        );

    writeHeld(store, undefined);
    return count;
  });
}

export function recordConflict(
  store: Store,
  conflict: {
    project: string;
    plan: string;
    path: string;
    sha256: string;
    event: string;
    local: string;
  },
): void {
  const { project, plan, ...payload } = conflict;
  appendEvent(store, {
    kind: "stored",
    type: "copy-conflict",
    at: Date.now(),
    project,
    plan,
    payload,
  });
}
