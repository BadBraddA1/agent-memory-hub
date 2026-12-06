-- Memory hub schema v1. All timestamps are server-assigned epoch milliseconds (UTC).
CREATE TABLE agents (
  id           TEXT PRIMARY KEY,              -- e.g. 'agent-01', 'fleet-a'
  display_name TEXT NOT NULL,
  token_hash   TEXT UNIQUE,                   -- hex HMAC-SHA256(pepper, token); plaintext never stored.
                                              -- NULL for fleet children: they can never authenticate on their own.
  role         TEXT NOT NULL DEFAULT 'agent', -- 'agent' only in v1; admin ops are out-of-band (wrangler d1), never via agent tokens
  client_group TEXT NOT NULL DEFAULT 'remote' CHECK (client_group IN ('shared', 'remote', 'local')),
  parent_id    TEXT REFERENCES agents(id),    -- set for children of a shared principal (e.g. fleet-a/agent-01)
  created_at   INTEGER NOT NULL,
  rotated_at   INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX idx_agents_parent ON agents(parent_id);

CREATE TABLE notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  topic      TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '',        -- space-separated, lowercased
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_notes_topic_time ON notes(topic, created_at, id);
CREATE INDEX idx_notes_agent_time ON notes(agent_id, created_at);

CREATE VIRTUAL TABLE notes_fts USING fts5(
  body, topic, tags,
  content='notes', content_rowid='id',
  tokenize='porter unicode61'
);
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, body, topic, tags) VALUES (new.id, new.body, new.topic, new.tags);
END;
CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, body, topic, tags) VALUES ('delete', old.id, old.body, old.topic, old.tags);
END;
CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, body, topic, tags) VALUES ('delete', old.id, old.body, old.topic, old.tags);
  INSERT INTO notes_fts(rowid, body, topic, tags) VALUES (new.id, new.body, new.topic, new.tags);
END;

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent TEXT NOT NULL REFERENCES agents(id),   -- always the authenticated caller
  to_agent   TEXT NOT NULL REFERENCES agents(id),
  thread_id  TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at    INTEGER,                               -- first delivery via inbox(unread)
  acked_at   INTEGER
);
CREATE INDEX idx_msg_inbox  ON messages(to_agent, read_at, id);
CREATE INDEX idx_msg_unacked ON messages(to_agent, acked_at, id);
CREATE INDEX idx_msg_thread ON messages(thread_id, id);

CREATE TABLE activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  action     TEXT NOT NULL,
  topic      TEXT,
  detail     TEXT,
  ref        TEXT,              -- e.g. 'note:12', 'msg:7'
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_act_topic_time ON activity(topic, created_at, id);
CREATE INDEX idx_act_agent_time ON activity(agent_id, created_at);
