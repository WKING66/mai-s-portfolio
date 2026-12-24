"""隔离知识空间、安装词法索引并记录当前生效的向量空间。"""

import hashlib
import json

from alembic import op
from sqlalchemy import text

revision = "0016"
down_revision = "0015"


def _initialize_pointer() -> None:
    connection = op.get_bind()
    stored = connection.execute(text("""
        SELECT space_key FROM knowledge_source_state
        WHERE is_active AND source_type = 1
        GROUP BY space_key ORDER BY count(*) DESC, max(applied_at) DESC, space_key
    """)).scalars().all()
    configured = connection.execute(text("""
        SELECT m.id, m.revision, m.model_key, m.config, p.base_url
        FROM model_route r
        JOIN model_config m ON m.id = r.model_config_id
        JOIN model_provider p ON p.id = m.model_provider_id
        WHERE r.type = 2 AND NOT r.is_removed AND m.is_active AND p.api_key IS NOT NULL
        ORDER BY r.position
    """))
    for model in configured:
        dimensions = model.config.get("dimensions")
        if type(dimensions) is not int or not 0 < dimensions <= 16000:
            continue
        fields = {
            "modelId": model.id, "modelRevision": model.revision, "modelKey": model.model_key,
            "dimensions": dimensions, "deployment": model.base_url.rstrip("/"),
            "normalization": "provider-output", "preprocessVersion": "knowledge-text-v1",
        }
        encoded = json.dumps(fields, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        key = hashlib.sha256(encoded.encode("utf-8")).digest()
        if key in stored:
            connection.execute(text("""
                INSERT INTO knowledge_space_pointer
                    (space_key, preprocess_version, model_id, model_revision, model_key,
                     dimensions, deployment, normalization)
                VALUES (:key, :preprocessVersion, :modelId, :modelRevision, :modelKey,
                        :dimensions, :deployment, :normalization)
            """), {"key": key, **fields})
            return
    if stored:
        # 旧模型已离开执行链时保留已有指纹，管理端据此报告配置变化。
        connection.execute(text("""
            INSERT INTO knowledge_space_pointer (space_key, preprocess_version)
            VALUES (:key, 'knowledge-text-v1')
        """), {"key": stored[0]})
    else:
        op.execute("INSERT INTO knowledge_space_pointer DEFAULT VALUES")


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public")
    op.execute("""
        CREATE TABLE knowledge_space_pointer (
            id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            space_key bytea CHECK (octet_length(space_key) = 32),
            preprocess_version text,
            model_id bigint,
            model_revision bigint,
            model_key text,
            dimensions integer CHECK (dimensions BETWEEN 1 AND 16000),
            deployment text,
            normalization text,
            updated_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((space_key IS NULL) = (preprocess_version IS NULL)),
            CHECK (num_nonnulls(model_id, model_revision, model_key, dimensions, deployment, normalization)
                   IN (0, 6)),
            CHECK (space_key IS NOT NULL OR model_id IS NULL)
        )
    """)
    _initialize_pointer()
    op.execute("""
        ALTER TABLE knowledge_source_state DROP CONSTRAINT knowledge_source_state_check;
        UPDATE knowledge_source_state AS state SET space_key = coalesce(
            (SELECT chunk.space_key FROM knowledge_chunk AS chunk
             WHERE chunk.source_type = state.source_type AND chunk.source_id = state.source_id
             ORDER BY chunk.change_seq DESC, chunk.ordinal LIMIT 1),
            (SELECT space_key FROM knowledge_space_pointer WHERE id = 1),
            decode(repeat('00', 32), 'hex')
        )
        WHERE NOT state.is_active AND state.space_key IS NULL;
        ALTER TABLE knowledge_source_state
            ALTER COLUMN space_key SET NOT NULL,
            DROP CONSTRAINT knowledge_source_state_source_type_source_id_key,
            ADD CONSTRAINT knowledge_source_state_space_source_key UNIQUE (space_key, source_type, source_id),
            ADD CONSTRAINT knowledge_source_state_activity_check
                CHECK ((is_active AND chunk_count > 0) OR (NOT is_active AND chunk_count = 0));
        DROP INDEX knowledge_chunk_reuse_idx;
        ALTER TABLE knowledge_chunk
            DROP CONSTRAINT knowledge_chunk_source_type_source_id_change_seq_ordinal_key,
            DROP COLUMN content_hash,
            ADD CONSTRAINT knowledge_chunk_space_version_key UNIQUE
                (space_key, source_type, source_id, change_seq, ordinal);
        CREATE INDEX knowledge_chunk_trgm_idx ON knowledge_chunk
            USING gin (chunk_text public.gin_trgm_ops) WHERE cleared_at IS NULL;
        CREATE INDEX knowledge_chunk_space_id_idx ON knowledge_chunk (space_key, id)
    """)


def downgrade() -> None:
    raise RuntimeError("Keep migration 0016 and switch the knowledge pointer to the previous space.")
