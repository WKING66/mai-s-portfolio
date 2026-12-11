ALTER TABLE agent_turn
    ADD COLUMN response_kind smallint NOT NULL DEFAULT 0 CHECK (response_kind IN (0, 1, 2)),
    ADD COLUMN error_code varchar(32),
    ADD CONSTRAINT agent_turn_public_failure_ck CHECK (
        error_code IS NULL OR (status = 4 AND error_code IN (
            'MODEL_UNAVAILABLE', 'AGENT_OFFLINE', 'EXECUTION_FAILED',
            'EXECUTION_NOT_FOUND', 'EXECUTION_TEXT_EXPIRED'
        ))
    ),
    ADD CONSTRAINT agent_turn_static_ck CHECK (
        response_kind = 0 OR (
            status = 3 AND execution_id IS NULL AND quota_at IS NOT NULL AND answer <> ''
            AND cardinality(sources) = 0 AND usage_status = 1
            AND input_tokens IS NOT DISTINCT FROM 0 AND output_tokens IS NOT DISTINCT FROM 0
        )
    );

COMMENT ON COLUMN agent_turn.response_kind IS '答复类型：0 模型，1 静态拒答，2 静态常见问答';
COMMENT ON COLUMN agent_turn.error_code IS '失败轮次对外公开的错误码，旧数据可以为空';

CREATE TABLE site_static_template (
    id bigserial PRIMARY KEY,
    template_key varchar(64) NOT NULL CHECK (template_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
    kind smallint NOT NULL CHECK (kind IN (1, 2)),
    answer varchar(2000) NOT NULL CHECK (btrim(answer) <> ''),
    enabled boolean NOT NULL DEFAULT true,
    is_deleted boolean NOT NULL DEFAULT false,
    CHECK (kind = 2 OR template_key NOT LIKE 'system\_%' ESCAPE '\'),
    CHECK (kind <> 2 OR (enabled AND NOT is_deleted AND char_length(answer) <= 400))
);
CREATE UNIQUE INDEX site_static_template_key_uk ON site_static_template (template_key)
    WHERE NOT is_deleted;

COMMENT ON TABLE site_static_template IS 'AI 向导的系统提示和静态常见问答';
COMMENT ON COLUMN site_static_template.id IS '静态模板编号';
COMMENT ON COLUMN site_static_template.template_key IS '未删除模板的唯一键';
COMMENT ON COLUMN site_static_template.kind IS '模板类型：1 常见问答，2 系统模板';
COMMENT ON COLUMN site_static_template.answer IS '面向访客的回复正文';
COMMENT ON COLUMN site_static_template.enabled IS '是否启用，系统模板始终启用';
COMMENT ON COLUMN site_static_template.is_deleted IS '是否软删除，系统模板不可删除';

INSERT INTO site_static_template (template_key, kind, answer) VALUES
    ('system_refusal', 2, '这个问题我无法回答。欢迎询问本站的文章或项目。'),
    ('system_offline', 2, 'AI 向导暂时离线，你可以先看看这些站内入口。');

CREATE TABLE agent_match_rule (
    id bigserial PRIMARY KEY,
    mode smallint NOT NULL CHECK (mode IN (1, 2, 3)),
    phrase varchar(120) COLLATE "C" NOT NULL CHECK (phrase <> '' AND phrase = btrim(phrase)),
    template_id bigint,
    priority smallint NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 999),
    enabled boolean NOT NULL DEFAULT true,
    is_deleted boolean NOT NULL DEFAULT false,
    CHECK ((mode = 3) = (template_id IS NOT NULL)),
    CHECK (mode <> 2 OR phrase ~ '^[a-z0-9_]+$'),
    CHECK (mode <> 3 OR char_length(phrase) <= 80)
);
CREATE UNIQUE INDEX agent_match_rule_phrase_uk ON agent_match_rule (mode, phrase)
    WHERE NOT is_deleted;
CREATE INDEX agent_match_rule_template_id_idx ON agent_match_rule (template_id)
    WHERE template_id IS NOT NULL AND NOT is_deleted;

COMMENT ON TABLE agent_match_rule IS 'AI 向导的黑名单规则与静态常见问答别名';
COMMENT ON COLUMN agent_match_rule.id IS '匹配规则编号';
COMMENT ON COLUMN agent_match_rule.mode IS '匹配方式：1 子串，2 ASCII 完整单词，3 常见问答精确别名';
COMMENT ON COLUMN agent_match_rule.phrase IS '由 Java 写入口归一化后的匹配短语';
COMMENT ON COLUMN agent_match_rule.template_id IS '常见问答模板编号，仅精确别名使用，由应用事务维护关联';
COMMENT ON COLUMN agent_match_rule.priority IS '黑名单匹配优先级，值越小越优先';
COMMENT ON COLUMN agent_match_rule.enabled IS '规则是否启用';
COMMENT ON COLUMN agent_match_rule.is_deleted IS '规则是否软删除';
