-- history() reads agent-authored activity for a topic in time order; skip the server's write_note duplicates
-- without scanning them (one per note) — keeps rows_read ≈ limit.
CREATE INDEX idx_act_topic_visible ON activity(topic, created_at, id) WHERE NOT (kind = 'server' AND action = 'write_note');
