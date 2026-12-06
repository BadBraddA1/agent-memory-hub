-- Client-supplied idempotency keys let agents retry safely after timeouts / outages
-- without creating duplicate notes or messages. Scoped per authenticated agent.
ALTER TABLE notes ADD COLUMN idem_key TEXT;
ALTER TABLE messages ADD COLUMN idem_key TEXT;
CREATE UNIQUE INDEX uq_notes_idem ON notes(agent_id, idem_key) WHERE idem_key IS NOT NULL;
CREATE UNIQUE INDEX uq_msg_idem ON messages(from_agent, idem_key) WHERE idem_key IS NOT NULL;
