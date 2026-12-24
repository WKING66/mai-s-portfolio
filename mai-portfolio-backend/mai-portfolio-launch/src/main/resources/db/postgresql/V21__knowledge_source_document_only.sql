-- PROFILE 知识源已废弃。仅删除对应的旧队列行，避免收紧类型约束时因存量记录校验失败而中止迁移。
DELETE FROM knowledge_source_sync_queue WHERE source_type = 2;

ALTER TABLE knowledge_source_sync_queue
    DROP CONSTRAINT knowledge_source_sync_queue_source_type_check,
    ADD CONSTRAINT knowledge_source_sync_queue_source_type_check CHECK (source_type = 1);

COMMENT ON COLUMN document.publish_status IS '发布状态：0 未上架，1 已上架，2 已下架';
COMMENT ON COLUMN document.visibility_level IS '可见性：1 公开，2 不在公开博客展示但可参与知识索引，3 私有';
COMMENT ON COLUMN document.ai_index_enabled IS '文档是否允许参与 AI 知识索引';

COMMENT ON TABLE knowledge_source_sync_queue IS '文档知识索引的当前同步目标与执行租约，每篇文档最多一条';
COMMENT ON COLUMN knowledge_source_sync_queue.id IS '自增队列主键';
COMMENT ON COLUMN knowledge_source_sync_queue.source_type IS '知识源类型：1 文档正式正文';
COMMENT ON COLUMN knowledge_source_sync_queue.source_id IS '知识源文档 ID';
COMMENT ON COLUMN knowledge_source_sync_queue.change_seq IS '同一文档同步目标递增的变更序号';
COMMENT ON COLUMN knowledge_source_sync_queue.projection_hash IS '构建投影的 32 字节 SHA-256 指纹，清理任务为空';
COMMENT ON COLUMN knowledge_source_sync_queue.action IS '同步动作：1 构建，2 撤回，3 彻底清除';
COMMENT ON COLUMN knowledge_source_sync_queue.build_mode IS '调度模式：1 立即，2 离峰';
COMMENT ON COLUMN knowledge_source_sync_queue.status IS '任务状态：0 待领取，1 已领取，2 待重试，3 已完成，4 已终止';
COMMENT ON COLUMN knowledge_source_sync_queue.due_at IS '任务最早可领取时间';
COMMENT ON COLUMN knowledge_source_sync_queue.lease_token IS '当前执行租约的令牌，未持有租约时为空';
COMMENT ON COLUMN knowledge_source_sync_queue.lease_until IS '当前租约的到期时间，未持有租约时为空';
COMMENT ON COLUMN knowledge_source_sync_queue.attempt_count IS '当前同步目标已被领取的次数';
COMMENT ON COLUMN knowledge_source_sync_queue.last_error IS '最近错误：1 传输失败，2 供应方失败，3 投影失效，4 租约超时';
COMMENT ON COLUMN knowledge_source_sync_queue.updated_at IS '队列记录的最近更新时间';
