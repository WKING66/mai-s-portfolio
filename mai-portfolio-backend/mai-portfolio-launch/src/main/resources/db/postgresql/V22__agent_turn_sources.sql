ALTER TABLE agent_turn ADD COLUMN sources text[] NOT NULL DEFAULT '{}'::text[];

COMMENT ON COLUMN agent_turn.sources IS '本轮经授权的公开文档 Slug，按检索顺序去重，与回答一并保留在会话历史';
