CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY CHECK (key IN ('incarnation', 'previous')),
  value TEXT NOT NULL CHECK (length(value) = 32 AND value NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE TABLE IF NOT EXISTS membership (
  position INTEGER PRIMARY KEY CHECK (position >= 0),
  hash BLOB NOT NULL UNIQUE CHECK (length(hash) = 32),
  entry BLOB NOT NULL CHECK (length(entry) > 64)
) STRICT;

CREATE TABLE IF NOT EXISTS pending (
  invite TEXT NOT NULL CHECK (length(invite) = 32 AND invite NOT GLOB '*[^0-9a-f]*'),
  device TEXT NOT NULL CHECK (length(device) = 32 AND device NOT GLOB '*[^0-9a-f]*'),
  signing BLOB NOT NULL CHECK (length(signing) = 32),
  wrapping BLOB NOT NULL CHECK (length(wrapping) = 32),
  nonce TEXT NOT NULL CHECK (length(nonce) = 32 AND nonce NOT GLOB '*[^0-9a-f]*'),
  mac BLOB NOT NULL CHECK (length(mac) = 32),
  signature BLOB NOT NULL CHECK (length(signature) = 64),
  expires INTEGER NOT NULL CHECK (expires >= 0),
  protocol INTEGER NOT NULL DEFAULT 1 CHECK (protocol IN (1, 2)),
  PRIMARY KEY (invite, device),
  UNIQUE (device)
) STRICT;

CREATE TABLE IF NOT EXISTS events (
  hub_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL CHECK (length(author) = 32 AND author NOT GLOB '*[^0-9a-f]*'),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  previous BLOB NOT NULL CHECK (length(previous) = 32),
  id TEXT NOT NULL UNIQUE CHECK ((length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*') OR (length(id) = 36 AND id GLOB '????????-????-????-????-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*' AND length(replace(id, '-', '')) = 32)),
  epoch INTEGER NOT NULL CHECK (epoch BETWEEN 1 AND 65535),
  envelope BLOB NOT NULL CHECK (length(envelope) >= 31 AND hex(substr(envelope, 1, 1)) = '01' AND hex(substr(envelope, 2, 2)) = printf('%04X', epoch)),
  signature BLOB NOT NULL CHECK (length(signature) = 64),
  UNIQUE (author, sequence)
) STRICT;

CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  epoch INTEGER NOT NULL CHECK (epoch BETWEEN 1 AND 65535),
  envelope BLOB NOT NULL CHECK (length(envelope) >= 31 AND hex(substr(envelope, 1, 1)) = '01' AND hex(substr(envelope, 2, 2)) = printf('%04X', epoch))
) STRICT;

CREATE TABLE IF NOT EXISTS tombstones (
  blob TEXT PRIMARY KEY CHECK (length(blob) = 32 AND blob NOT GLOB '*[^0-9a-f]*'),
  event TEXT NOT NULL REFERENCES events (id)
) STRICT;

CREATE TABLE IF NOT EXISTS leases (
  key TEXT PRIMARY KEY CHECK (length(key) = 64 AND key NOT GLOB '*[^0-9a-f]*'),
  holder TEXT NOT NULL CHECK (length(holder) = 32 AND holder NOT GLOB '*[^0-9a-f]*'),
  token TEXT NOT NULL UNIQUE CHECK (length(token) = 32 AND token NOT GLOB '*[^0-9a-f]*'),
  acquired INTEGER NOT NULL CHECK (acquired >= 0),
  expires INTEGER NOT NULL CHECK (expires > acquired),
  pinned INTEGER NOT NULL CHECK (pinned IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS operations (
  device TEXT NOT NULL CHECK (length(device) = 32 AND device NOT GLOB '*[^0-9a-f]*'),
  id TEXT NOT NULL CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  intent TEXT NOT NULL CHECK (length(intent) = 64 AND intent NOT GLOB '*[^0-9a-f]*'),
  status INTEGER NOT NULL CHECK (status BETWEEN 200 AND 599),
  body TEXT NOT NULL CHECK (json_valid(body)),
  time INTEGER NOT NULL CHECK (time >= 0),
  PRIMARY KEY (device, id)
) STRICT;

CREATE TABLE IF NOT EXISTS signatures (
  digest BLOB PRIMARY KEY CHECK (length(digest) = 32),
  time INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS signatures_time ON signatures (time);

CREATE INDEX IF NOT EXISTS operations_time ON operations (time);

CREATE INDEX IF NOT EXISTS pending_expires ON pending (expires, device);
