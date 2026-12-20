-- pragma: foreign_keys=off
-- Decouple IM bot connections from agents (1:1 dynamic binding / bot pool).
-- A connection may exist unbound (agent_id IS NULL) and be bound/rebound to any agent
-- without losing credentials, chats, messages, or contacts. Deleting an agent leaves
-- external bot connections unbound instead of cascade-deleting them.

DROP TRIGGER IF EXISTS messages_onboarding_insert;
DROP TRIGGER IF EXISTS messages_onboarding_update;

CREATE TABLE connections_new (
  id               TEXT PRIMARY KEY,
  agent_id         TEXT REFERENCES agents(id) ON DELETE SET NULL,
  platform         TEXT NOT NULL,
  bot_id           TEXT,
  bot_name         TEXT,
  state            TEXT NOT NULL,
  state_detail     TEXT,
  secret_ref       TEXT,
  access           TEXT NOT NULL DEFAULT 'open',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  owner_id         TEXT,
  claim_code       TEXT,
  claim_expires_at INTEGER
) STRICT;

INSERT INTO connections_new (
  id, agent_id, platform, bot_id, bot_name, state, state_detail,
  secret_ref, access, created_at, updated_at, owner_id, claim_code, claim_expires_at
)
SELECT
  id, agent_id, platform, bot_id, bot_name, state, state_detail,
  secret_ref, access, created_at, updated_at, owner_id, claim_code, claim_expires_at
FROM connections;

DROP TABLE connections;
ALTER TABLE connections_new RENAME TO connections;
CREATE INDEX connections_agent ON connections(agent_id);
CREATE INDEX connections_unbound ON connections(platform) WHERE agent_id IS NULL;

CREATE TRIGGER messages_onboarding_insert AFTER INSERT ON messages
WHEN new.direction = 'out' AND new.state = 'sent' AND new.notice = 0
BEGIN
  UPDATE agents SET has_replied = 1
  WHERE has_replied = 0 AND id = (
    SELECT n.agent_id FROM chats c JOIN connections n ON n.id = c.connection_id
    WHERE c.id = new.chat_id AND n.platform <> 'local' AND n.agent_id IS NOT NULL
  );
END;

CREATE TRIGGER messages_onboarding_update AFTER UPDATE OF state ON messages
WHEN new.direction = 'out' AND new.state = 'sent' AND new.notice = 0
BEGIN
  UPDATE agents SET has_replied = 1
  WHERE has_replied = 0 AND id = (
    SELECT n.agent_id FROM chats c JOIN connections n ON n.id = c.connection_id
    WHERE c.id = new.chat_id AND n.platform <> 'local' AND n.agent_id IS NOT NULL
  );
END;
