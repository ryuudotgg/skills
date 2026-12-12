import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CryptoRefusal, PROTOCOL, parseId, randomId, type Id } from "@renga/core";

export type Tx = Database;

export type Incarnations = { readonly current: Id; readonly previous: Id | undefined };

export const SKEW = 5 * 60 * 1000;

export const RESTORE_MARKER = ".restored";

const HEX32 = (column: string) =>
  `CHECK (length(${column}) = 32 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const BYTES = (column: string, length: number) => `CHECK (length(${column}) = ${length})`;

const MARKER = `x'${PROTOCOL.toString(16).padStart(2, "0")}'`;

const ENVELOPE = `CHECK (length(envelope) >= 31 AND substr(envelope, 1, 1) = ${MARKER} AND hex(substr(envelope, 2, 2)) = printf('%04X', epoch))`;

const EPOCH = "CHECK (epoch BETWEEN 1 AND 65535)";

const PENDING_PROTOCOL = "protocol INTEGER NOT NULL DEFAULT 1 CHECK (protocol IN (1, 2))";

const EVENT_ID = `CHECK ((length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*') OR (length(id) = 36 AND id GLOB '????????-????-????-????-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*' AND length(replace(id, '-', '')) = 32))`;

const EVENTS = `(
  hub_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL ${HEX32("author")},
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  previous BLOB NOT NULL ${BYTES("previous", 32)},
  id TEXT NOT NULL UNIQUE ${EVENT_ID},
  epoch INTEGER NOT NULL ${EPOCH},
  envelope BLOB NOT NULL ${ENVELOPE},
  signature BLOB NOT NULL ${BYTES("signature", 64)},
  UNIQUE (author, sequence)
) STRICT`;

const BLOBS = `(
  id TEXT PRIMARY KEY ${HEX32("id")},
  epoch INTEGER NOT NULL ${EPOCH},
  envelope BLOB NOT NULL ${ENVELOPE}
) STRICT`;

const RETIRED = "retired";

const META = `(
  key TEXT PRIMARY KEY CHECK (key IN ('incarnation', 'current', 'previous')),
  value TEXT NOT NULL CHECK (CASE key WHEN 'incarnation' THEN value = '${RETIRED}' ELSE length(value) = 32 AND value NOT GLOB '*[^0-9a-f]*' END)
) STRICT`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta ${META};

CREATE TABLE IF NOT EXISTS membership (
  position INTEGER PRIMARY KEY CHECK (position >= 0),
  hash BLOB NOT NULL UNIQUE ${BYTES("hash", 32)},
  entry BLOB NOT NULL CHECK (length(entry) > 64)
) STRICT;

CREATE TABLE IF NOT EXISTS pending (
  invite TEXT NOT NULL ${HEX32("invite")},
  device TEXT NOT NULL ${HEX32("device")},
  signing BLOB NOT NULL ${BYTES("signing", 32)},
  wrapping BLOB NOT NULL ${BYTES("wrapping", 32)},
  nonce TEXT NOT NULL ${HEX32("nonce")},
  mac BLOB NOT NULL ${BYTES("mac", 32)},
  signature BLOB NOT NULL ${BYTES("signature", 64)},
  expires INTEGER NOT NULL CHECK (expires >= 0),
  ${PENDING_PROTOCOL},
  PRIMARY KEY (invite, device),
  UNIQUE (device)
) STRICT;

CREATE TABLE IF NOT EXISTS events ${EVENTS};

CREATE TABLE IF NOT EXISTS blobs ${BLOBS};

CREATE TABLE IF NOT EXISTS tombstones (
  blob TEXT PRIMARY KEY ${HEX32("blob")},
  event TEXT NOT NULL REFERENCES events (id)
) STRICT;

CREATE TABLE IF NOT EXISTS leases (
  key TEXT PRIMARY KEY CHECK (length(key) = 64 AND key NOT GLOB '*[^0-9a-f]*'),
  holder TEXT NOT NULL ${HEX32("holder")},
  token TEXT NOT NULL UNIQUE ${HEX32("token")},
  acquired INTEGER NOT NULL CHECK (acquired >= 0),
  expires INTEGER NOT NULL CHECK (expires > acquired),
  pinned INTEGER NOT NULL CHECK (pinned IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS operations (
  device TEXT NOT NULL ${HEX32("device")},
  id TEXT NOT NULL ${HEX32("id")},
  intent TEXT NOT NULL CHECK (length(intent) = 64 AND intent NOT GLOB '*[^0-9a-f]*'),
  status INTEGER NOT NULL CHECK (status BETWEEN 200 AND 599),
  body TEXT NOT NULL CHECK (json_valid(body)),
  time INTEGER NOT NULL CHECK (time >= 0),
  PRIMARY KEY (device, id)
) STRICT;

CREATE TABLE IF NOT EXISTS signatures (
  digest BLOB PRIMARY KEY ${BYTES("digest", 32)},
  time INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS signatures_time ON signatures (time);

CREATE INDEX IF NOT EXISTS operations_time ON operations (time);

CREATE INDEX IF NOT EXISTS pending_expires ON pending (expires, device);
`;

export function openStore(
  dir: string,
  log: (line: string) => void,
): { db: Database; incarnations: Incarnations } {
  mkdirSync(dir, { recursive: true });

  const db = new Database(join(dir, "hub.db"), { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = OFF");

  try {
    db.transaction(() => {
      migrate(db, log);
      db.run("DELETE FROM pending WHERE protocol = 1");
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }

  db.exec("PRAGMA foreign_keys = ON");

  const marker = join(dir, RESTORE_MARKER);
  const restored = existsSync(marker);
  const incarnations = db.transaction(() => settleIncarnation(db, restored)).immediate();

  if (restored) rmSync(marker, { force: true });

  return { db, incarnations };
}

function checkMarkers(db: Database): void {
  const unsupported = db
    .query<{ position: number }, []>(
      `SELECT position FROM membership WHERE substr(entry, 1, 1) <> ${MARKER} ORDER BY position LIMIT 1`,
    )
    .get();

  if (unsupported) throw new CryptoRefusal("malformed", unsupported.position);

  const unknown = `substr(envelope, 1, 1) <> ${MARKER}`;
  for (const table of ["events", "blobs"]) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${table}_unknown_marker ON ${table}(id) WHERE ${unknown}`);

    if (db.query(`SELECT 1 FROM ${table} WHERE ${unknown} LIMIT 1`).get())
      throw new CryptoRefusal("envelope-version");
  }
}

const MIGRATIONS: readonly ((db: Database) => void)[] = [
  (db) => {
    addPendingProtocol(db);
    rebuild(
      db,
      "meta",
      META,
      "key, value",
      `SELECT iif(key = 'incarnation', 'current', key), value FROM meta WHERE value <> '${RETIRED}'`,
    );

    // A build from before store versions parses this key at start, so it stops instead of serving a store it would write wrongly.
    db.run(`INSERT INTO meta (key, value) VALUES ('incarnation', '${RETIRED}')`);

    rebuild(
      db,
      "events",
      EVENTS,
      "hub_seq, author, sequence, previous, id, epoch, envelope, signature",
    );

    rebuild(db, "blobs", BLOBS, "id, epoch, envelope");
  },
];

export const STORE_VERSION = MIGRATIONS.length;

function storeVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

function migrate(db: Database, log: (line: string) => void): void {
  const found = storeVersion(db);
  if (found > STORE_VERSION)
    throw new Error(`hub.db is store version ${found}, this hub reads up to ${STORE_VERSION}`);

  if (found === STORE_VERSION) return checkMarkers(db);

  const held = db.query("SELECT name FROM sqlite_schema LIMIT 1").get() !== null;
  if (held) log(`upgrading hub.db from store version ${found} to ${STORE_VERSION}`);

  db.exec(SCHEMA);
  checkMarkers(db);

  for (const step of MIGRATIONS.slice(found)) step(db);

  const broken = db.query("PRAGMA foreign_key_check").all();
  if (broken.length > 0) throw new Error("hub.db fails its foreign key check after the upgrade");

  db.exec(`PRAGMA user_version = ${STORE_VERSION}`);
}

function addPendingProtocol(db: Database): void {
  const columns = db
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('pending')")
    .all();

  if (!columns.some((column) => column.name === "protocol"))
    db.exec(`ALTER TABLE pending ADD COLUMN ${PENDING_PROTOCOL}`);
}

function rebuild(
  db: Database,
  table: string,
  shape: string,
  columns: string,
  source = `SELECT ${columns} FROM ${table}`,
): void {
  const counter = db
    .query<{ seq: number }, { table: string }>(
      "SELECT seq FROM sqlite_sequence WHERE name = $table",
    )
    .get({ table });

  db.exec(`CREATE TABLE ${table}_next ${shape}`);
  db.exec(`INSERT INTO ${table}_next (${columns}) ${source}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${table}_next RENAME TO ${table}`);
  if (counter === null) return;

  db.query<never, { table: string }>("DELETE FROM sqlite_sequence WHERE name = $table").run({
    table,
  });

  db.query<never, { table: string; seq: number }>(
    "INSERT INTO sqlite_sequence (name, seq) VALUES ($table, $seq)",
  ).run({ table, seq: counter.seq });
}

function metaValue(db: Database, key: "current" | "previous"): Id | undefined {
  const row = db
    .query<{ value: string }, { key: string }>("SELECT value FROM meta WHERE key = $key")
    .get({ key });

  return row === null ? undefined : parseId(row.value);
}

function settleIncarnation(db: Database, restored: boolean): Incarnations {
  const current = metaValue(db, "current");
  if (current !== undefined && !restored) return { current, previous: metaValue(db, "previous") };

  const minted = randomId();
  const upsert = db.query<never, { key: string; value: string }>(
    "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  );

  upsert.run({ key: "current", value: minted });
  if (current !== undefined) upsert.run({ key: "previous", value: current });
  db.run("DELETE FROM signatures");

  return { current: minted, previous: current };
}

export function commit<T>(db: Database, body: (tx: Tx) => T): T {
  return db.transaction(() => body(db)).immediate();
}

export function savepoint<T>(tx: Tx, body: (tx: Tx) => T): T {
  return tx.transaction(() => body(tx))();
}

export function spend(tx: Tx, digest: Uint8Array, time: number, now: number): "spent" | "replayed" {
  tx.query<never, { cutoff: number }>("DELETE FROM signatures WHERE time < $cutoff").run({
    cutoff: now - 2 * SKEW,
  });

  const inserted = tx
    .query<never, { digest: Uint8Array; time: number }>(
      "INSERT INTO signatures (digest, time) VALUES ($digest, $time) ON CONFLICT (digest) DO NOTHING",
    )
    .run({ digest, time });

  return inserted.changes === 1 ? "spent" : "replayed";
}
