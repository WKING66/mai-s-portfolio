-- 1) 记录检索当前真正生效的索引版本。常规修订期间旧版本仍可检索，构建完成后才原子切换到新版本。
ALTER TABLE knowledge_source_sync_queue
    ADD COLUMN ready_change_seq bigint
        CONSTRAINT knowledge_source_sync_queue_ready_change_seq_check
        CHECK (ready_change_seq IS NULL OR ready_change_seq > 0);

-- 已收到构建回执的行就是当前生效版本；待领取、失败和清理任务保持为空。
UPDATE knowledge_source_sync_queue SET ready_change_seq = change_seq WHERE status = 3 AND action = 1;

-- 2) 移除离峰调度。存量离峰构建归并为立即构建；列保留并给默认值，回退旧版应用时不会报缺列。
UPDATE knowledge_source_sync_queue
SET due_at = now()
WHERE status IN (0, 2) AND build_mode = 2 AND due_at > now();

UPDATE knowledge_source_sync_queue SET build_mode = 1 WHERE build_mode = 2;
ALTER TABLE knowledge_source_sync_queue ALTER COLUMN build_mode SET DEFAULT 1;

-- 3) 瞬时故障不再因尝试次数耗尽而终止。放宽上限后长冷却退避可以继续重试直至自愈。
ALTER TABLE knowledge_source_sync_queue
    DROP CONSTRAINT knowledge_source_sync_queue_attempt_count_check,
    ADD CONSTRAINT knowledge_source_sync_queue_attempt_count_check CHECK (attempt_count >= 0);

-- 瞬时故障耗尽尝试次数的历史任务立即恢复重试；投影错误继续保持终止状态。
UPDATE knowledge_source_sync_queue
SET status = 2, due_at = now(), updated_at = now()
WHERE status = 4 AND attempt_count >= 5 AND COALESCE(last_error, 0) <> 3;

COMMENT ON COLUMN knowledge_source_sync_queue.ready_change_seq IS '当前检索生效的变更序号，尚未构建成功或已撤回时为空';
COMMENT ON COLUMN knowledge_source_sync_queue.build_mode IS '保留的历史调度列，当前固定为 1 立即';
COMMENT ON COLUMN knowledge_source_sync_queue.attempt_count IS '当前同步目标已被领取的次数，瞬时故障按长冷却持续重试';
