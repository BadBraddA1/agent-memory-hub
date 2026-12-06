-- (1) activity.kind separates Worker-generated audit events ('server')
--     from free-text entries agents submit via log_activity ('agent'). Agents can never set kind.
ALTER TABLE activity ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent' CHECK (kind IN ('server', 'agent'));
CREATE INDEX idx_act_kind_time ON activity(kind, created_at);

-- (2) Store the VERIFIED credential (principal) separately from the
--     acting/claimed agent. identity = 'verified' only when agent_id = principal_id and the principal
--     is not in a shared-secret group ('shared'). Everything else is reported as 'claimed'.
ALTER TABLE notes    ADD COLUMN principal_id TEXT NOT NULL DEFAULT '' REFERENCES agents(id);
ALTER TABLE messages ADD COLUMN from_principal TEXT NOT NULL DEFAULT '' REFERENCES agents(id);
ALTER TABLE activity ADD COLUMN principal_id TEXT NOT NULL DEFAULT '' REFERENCES agents(id);
ALTER TABLE notes    ADD COLUMN identity TEXT NOT NULL DEFAULT 'claimed' CHECK (identity IN ('verified', 'claimed'));
ALTER TABLE messages ADD COLUMN identity TEXT NOT NULL DEFAULT 'claimed' CHECK (identity IN ('verified', 'claimed'));
ALTER TABLE activity ADD COLUMN identity TEXT NOT NULL DEFAULT 'claimed' CHECK (identity IN ('verified', 'claimed'));

-- provenance of stored text, so relayed web/email content is labeled.
ALTER TABLE notes    ADD COLUMN source TEXT NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'relayed:web', 'relayed:email', 'relayed:other'));
ALTER TABLE messages ADD COLUMN source TEXT NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'relayed:web', 'relayed:email', 'relayed:other'));
