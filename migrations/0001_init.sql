-- chat-mail. Later migrations only add tables or columns (never drop or rename), so a code rollback stays safe.

-- Current state of each role. role_events is the log behind it.
CREATE TABLE roles (
  role TEXT PRIMARY KEY,              -- project/role
  project TEXT NOT NULL,
  covers TEXT NOT NULL DEFAULT '',
  holder TEXT NOT NULL,               -- which chat holds it, or 'connection:<id>' for a one-role app
  surface TEXT NOT NULL DEFAULT '',
  claimed_at TEXT NOT NULL,           -- ISO time with offset
  last_seen TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'closed', 'renamed')),
  renamed_to TEXT NOT NULL DEFAULT ''
);
CREATE INDEX roles_project ON roles (project);

-- Append only.
CREATE TABLE role_events (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL,
  event TEXT NOT NULL,                -- claim, close, seen
  holder TEXT NOT NULL,
  time TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'   -- JSON: covers, surface, replaces, renamed_from, renamed_to, by
);
CREATE INDEX role_events_role ON role_events (role, id);

-- Mailboxes that exist, with or without a chat: project/role, or project/_general.
CREATE TABLE boxes (
  box TEXT PRIMARY KEY,
  project TEXT NOT NULL
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  box TEXT NOT NULL,                  -- where it lies
  name TEXT NOT NULL,                 -- <YYYYMMDD-HHMM>-<from-role>-<subject-slug>.md
  from_role TEXT NOT NULL,
  to_role TEXT NOT NULL,
  time TEXT NOT NULL,
  subject TEXT NOT NULL,
  in_reply_to TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  handled_at TEXT,                    -- NULL: unread
  handled_by TEXT,
  trash_id INTEGER,                   -- set: deleted, see trash
  to_app INTEGER,                     -- set: written to this outside app (connections.app_id); it sees no other mail
  from_app INTEGER,                   -- set: written by this outside app
  UNIQUE (box, name)
);
CREATE INDEX messages_unread ON messages (box) WHERE handled_at IS NULL AND trash_id IS NULL;
CREATE INDEX messages_name ON messages (name);
CREATE INDEX messages_trash ON messages (trash_id) WHERE trash_id IS NOT NULL;

-- Nothing is erased: a delete hides messages (messages.trash_id) and keeps the role rows here as JSON.
CREATE TABLE trash (
  id INTEGER PRIMARY KEY,
  target TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',   -- JSON rows of the roles table
  boxes TEXT NOT NULL DEFAULT '[]',   -- JSON list of names
  message_count INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT NOT NULL,
  restored_at TEXT
);

-- One row. The number goes up with each change, so an open page can ask "anything new?" for one row read.
-- login_secret is random and signs the sign-in challenges (src/auth.ts). It opens nothing by itself.
CREATE TABLE state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, login_secret TEXT NOT NULL);
INSERT INTO state (id, version, login_secret) VALUES (1, 1, lower(hex(randomblob(32))));

-- Apps and scripts that may use the mailbox. 'limited' acts as one role only and sends only to send_to.
CREATE TABLE connections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('oauth', 'key')),
  key_hash TEXT UNIQUE,               -- SHA-256 of the key; the key itself is shown once
  access TEXT NOT NULL CHECK (access IN ('full', 'limited')),
  role TEXT,                          -- limited only
  app_id INTEGER,                     -- limited only: stays the same when the owner says that it is the same app again
  send_to TEXT NOT NULL DEFAULT '[]', -- limited only: JSON list of roles
  sent_day TEXT NOT NULL DEFAULT '',  -- limited only: messages sent on this day, for the daily limit
  sent_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at INTEGER,               -- epoch milliseconds
  revoked_at TEXT,
  CHECK (access = 'full' OR role IS NOT NULL)
);

-- Passkey sign-in. Only public keys are stored.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  alg INTEGER NOT NULL,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
-- 'register': given out, taken once. 'login': already used (a fresh one is signed, not stored).
CREATE TABLE auth_challenges (
  challenge TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
  expires_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  passkey_id TEXT,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- OAuth 2.1 for MCP apps. Codes and tokens are kept as SHA-256 only.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'none',
  secret_hash TEXT,
  created_at TEXT NOT NULL,
  last_token_at TEXT
);
CREATE TABLE oauth_window (id INTEGER PRIMARY KEY CHECK (id = 1), open_until INTEGER NOT NULL);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  connection_id INTEGER NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id TEXT NOT NULL,
  connection_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX oauth_tokens_connection ON oauth_tokens (connection_id);
