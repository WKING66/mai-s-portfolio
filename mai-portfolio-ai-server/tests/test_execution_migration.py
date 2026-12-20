import os
import subprocess
import sys
from importlib import import_module
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from psycopg import Connection, sql
from psycopg.errors import CheckViolation

from app.service.prompt_catalog import DEFAULT_SCOPE_POLICY, DEFAULT_TOOL_ROUTING

TEST_DATABASE = os.getenv("AI_TEST_DATABASE_URL")


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
@pytest.mark.parametrize("custom_legacy", [None, "优先使用目录。推荐编号 [k]。"])
def test_cite_slug_migration_keeps_prompt_versions_and_activates_once(
    custom_legacy: str | None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    schema = f"cite_slug_migration_{uuid4().hex}"
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE)
    monkeypatch.setenv("AI_DB_SCHEMA", schema)
    monkeypatch.setenv("AI_SERVER_TOKEN", "migration-test-only-aaaaaaaaaaaaaaaa")
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    config.set_main_option("path_separator", "os")

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        try:
            command.upgrade(config, "0017")
            prompt_id = connection.execute(
                "SELECT id FROM prompt_config WHERE prompt_key = 'tool_routing'"
            ).fetchone()[0]

            def publish(content: str) -> int:
                version_id = connection.execute("""
                    INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
                    SELECT %s, max(version_no) + 1, %s, now() FROM prompt_version
                    WHERE prompt_config_id = %s RETURNING id
                """, (prompt_id, content, prompt_id)).fetchone()[0]
                connection.execute(
                    "UPDATE prompt_config SET active_version_id = %s WHERE id = %s",
                    (version_id, prompt_id),
                )
                return version_id

            def versions() -> list[tuple]:
                return connection.execute("""
                    SELECT version.id, version.version_no, version.content, version.id = config.active_version_id
                    FROM prompt_version AS version JOIN prompt_config AS config ON config.id = version.prompt_config_id
                    WHERE config.id = %s ORDER BY version.version_no
                """, (prompt_id,)).fetchall()

            if custom_legacy:
                publish(custom_legacy)
            before = versions()
            command.upgrade(config, "0018")
            migrated = versions()
            assert [row[:3] for row in migrated[:-1]] == [row[:3] for row in before]
            assert migrated[-1][1] == before[-1][1] + 1
            assert [row[-1] for row in migrated] == [False] * len(before) + [True]
            if custom_legacy:
                assert migrated[-1][2].startswith("优先使用目录。推荐标记 [cite:slug]。\n")
            else:
                assert "[cite:slug]" in migrated[-1][2]
                assert "推荐编号 [k]" not in migrated[-1][2]

            command.downgrade(config, "0017")
            assert versions() == migrated
            command.upgrade(config, "0018")
            assert versions() == migrated

            command.upgrade(config, "0019")
            inline = versions()
            assert [row[:3] for row in inline[:-1]] == [row[:3] for row in migrated]
            assert inline[-1][1] == migrated[-1][1] + 1
            assert [row[-1] for row in inline] == [False] * len(migrated) + [True]
            if custom_legacy:
                assert inline[-1][2].startswith("优先使用目录。推荐标记 {{cite:slug}}。\n")
                assert "不要用 Markdown 链接包裹" in inline[-1][2]
            else:
                recommendation_migration = import_module(
                    "migrations.versions.0020_recommendation_limit_tool_routing"
                )
                assert inline[-1][2] == recommendation_migration.PREVIOUS_TOOL_ROUTING
            command.downgrade(config, "0018")
            command.upgrade(config, "0019")
            assert versions() == inline

            maintained_inline = "维护者新策略。每条推荐都带对应的 {{cite:slug}}。"
            version_id = publish(maintained_inline)
            after_publish = versions()
            command.downgrade(config, "0018")
            command.upgrade(config, "0019")
            assert versions() == after_publish
            assert after_publish[-1] == (version_id, inline[-1][1] + 1, maintained_inline, True)

            command.downgrade(config, "0018")
            maintained = "维护者新策略。使用相应的 [cite:slug] 标记。"
            new_version = publish(maintained)
            custom = versions()
            command.downgrade(config, "0017")
            command.upgrade(config, "0018")
            assert versions() == custom
            assert custom[-1] == (new_version, after_publish[-1][1] + 1, maintained, True)
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
@pytest.mark.parametrize("customized", [False, True])
def test_recommendation_migration_updates_only_exact_default(
    customized: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    schema = f"recommendation_migration_{uuid4().hex}"
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE)
    monkeypatch.setenv("AI_DB_SCHEMA", schema)
    monkeypatch.setenv("AI_SERVER_TOKEN", "migration-test-only-aaaaaaaaaaaaaaaa")
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    config.set_main_option("path_separator", "os")

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))

        def versions() -> list[tuple]:
            return connection.execute("""
                SELECT version.version_no, version.content, version.id = config.active_version_id
                FROM prompt_version AS version JOIN prompt_config AS config ON config.id = version.prompt_config_id
                WHERE config.prompt_key = 'tool_routing' ORDER BY version.version_no
            """).fetchall()

        try:
            command.upgrade(config, "0019")
            if customized:
                # 即使维护者只做了一处细微调整，也不是应迁移的默认文案。
                connection.execute("""
                    UPDATE prompt_version SET content = content || ' '
                    WHERE id = (SELECT active_version_id FROM prompt_config WHERE prompt_key = 'tool_routing')
                """)
            before = versions()
            command.upgrade(config, "0020")
            migrated = versions()
            if customized:
                assert migrated == before
            else:
                assert migrated[:-1] == [(no, content, False) for no, content, _active in before]
                assert migrated[-1] == (before[-1][0] + 1, DEFAULT_TOOL_ROUTING, True)
            command.downgrade(config, "0019")
            assert versions() == migrated
            command.upgrade(config, "0020")
            assert versions() == migrated
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


def _configure_guide_slot(
    connection: Connection, prompt_key: str, state: str, updated: str,
) -> None:
    if state == "default":
        # 保持旧默认生效，同时用未激活的历史版本检验按最大版本号递增。
        connection.execute("""
            INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
            SELECT config.id, max(version.version_no) + 1, '未激活的历史版本', now()
            FROM prompt_config AS config JOIN prompt_version AS version ON version.prompt_config_id = config.id
            WHERE config.prompt_key = %s GROUP BY config.id
        """, (prompt_key,))
    elif state == "custom":
        # 保留可回退的旧默认历史，并检验只差一个空格的人工正文仍受保护。
        connection.execute("""
            WITH published AS (
                INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
                SELECT config.id, version.version_no + 1, version.content || ' ', now()
                FROM prompt_config AS config JOIN prompt_version AS version ON version.id = config.active_version_id
                WHERE config.prompt_key = %s
                RETURNING id, prompt_config_id
            )
            UPDATE prompt_config AS config SET active_version_id = published.id
            FROM published WHERE config.id = published.prompt_config_id
        """, (prompt_key,))
    else:
        # 模拟只有目标正文生效且没有旧默认历史可回退的槽位。
        connection.execute("""
            UPDATE prompt_version SET content = %s
            WHERE id = (SELECT active_version_id FROM prompt_config WHERE prompt_key = %s)
        """, (updated, prompt_key))


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
@pytest.mark.parametrize(("persona_state", "scope_state"), [
    ("default", "default"),
    ("custom", "default"),
    ("default", "preheated"),
    ("custom", "preheated"),
    ("preheated", "custom"),
])
def test_scope_and_persona_migration(
    persona_state: str, scope_state: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    schema = f"guide_migration_{uuid4().hex}"
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE)
    monkeypatch.setenv("AI_DB_SCHEMA", schema)
    monkeypatch.setenv("AI_SERVER_TOKEN", "migration-test-only-aaaaaaaaaaaaaaaa")
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    config.set_main_option("path_separator", "os")
    migration = import_module("migrations.versions.0021_codify_scope_policy_and_persona_guidance")

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))

        def versions(prompt_key: str) -> list[tuple]:
            return connection.execute("""
                SELECT version.id, version.version_no, version.content, version.id = config.active_version_id
                FROM prompt_version AS version JOIN prompt_config AS config ON config.id = version.prompt_config_id
                WHERE config.prompt_key = %s ORDER BY version.version_no
            """, (prompt_key,)).fetchall()

        try:
            command.upgrade(config, "0020")
            slots = (
                ("persona", persona_state, migration.UPDATED_PERSONA, 300, 332),
                ("scope_policy", scope_state, migration.UPDATED_SCOPE_POLICY, 278, 453),
            )
            for prompt_key, state, updated, old_length, new_length in slots:
                assert len(next(row[2] for row in versions(prompt_key) if row[3])) == old_length
                assert len(updated) == new_length
                _configure_guide_slot(connection, prompt_key, state, updated)
            before = {prompt_key: versions(prompt_key) for prompt_key, *_ in slots}

            command.upgrade(config, "0021")
            migrated = {prompt_key: versions(prompt_key) for prompt_key, *_ in slots}
            for prompt_key, state, updated, *_ in slots:
                if state == "default":
                    assert migrated[prompt_key][:-1] == [
                        (version_id, version_no, content, False)
                        for version_id, version_no, content, _ in before[prompt_key]
                    ]
                    assert migrated[prompt_key][-1][1:] == (before[prompt_key][-1][1] + 1, updated, True)
                else:
                    assert migrated[prompt_key] == before[prompt_key]

            command.downgrade(config, "0020")
            for prompt_key, state, *_ in slots:
                expected = before[prompt_key]
                if state == "default":
                    version_id, version_no, content, _ = migrated[prompt_key][-1]
                    expected = [*expected, (version_id, version_no, content, False)]
                assert versions(prompt_key) == expected
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
@pytest.mark.parametrize(("persona_state", "scope_state"), [
    ("default", "default"),
    ("custom", "default"),
    ("default", "preheated"),
    ("custom", "preheated"),
    ("preheated", "custom"),
])
def test_mermaid_and_plain_language_prompt_migration(
    persona_state: str, scope_state: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    schema = f"mermaid_migration_{uuid4().hex}"
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE)
    monkeypatch.setenv("AI_DB_SCHEMA", schema)
    monkeypatch.setenv("AI_SERVER_TOKEN", "migration-test-only-aaaaaaaaaaaaaaaa")
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    config.set_main_option("path_separator", "os")
    migration = import_module("migrations.versions.0022_relax_prompt_and_mermaid_guidance")
    assert migration.UPDATED_SCOPE_POLICY == DEFAULT_SCOPE_POLICY

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))

        def versions(prompt_key: str) -> list[tuple]:
            return connection.execute("""
                SELECT version.id, version.version_no, version.content, version.id = config.active_version_id
                FROM prompt_version AS version JOIN prompt_config AS config ON config.id = version.prompt_config_id
                WHERE config.prompt_key = %s ORDER BY version.version_no
            """, (prompt_key,)).fetchall()

        try:
            command.upgrade(config, "0021")
            slots = (
                ("persona", persona_state, migration.UPDATED_PERSONA, 332, 510),
                ("scope_policy", scope_state, DEFAULT_SCOPE_POLICY, 453, 641),
            )
            for prompt_key, state, updated, old_length, new_length in slots:
                assert len(next(row[2] for row in versions(prompt_key) if row[3])) == old_length
                assert len(updated) == new_length
                _configure_guide_slot(connection, prompt_key, state, updated)
            before = {prompt_key: versions(prompt_key) for prompt_key, *_ in slots}

            command.upgrade(config, "0022")
            migrated = {prompt_key: versions(prompt_key) for prompt_key, *_ in slots}
            for prompt_key, state, updated, *_ in slots:
                if state == "default":
                    assert migrated[prompt_key][:-1] == [
                        (version_id, version_no, content, False)
                        for version_id, version_no, content, _ in before[prompt_key]
                    ]
                    assert migrated[prompt_key][-1][1:] == (before[prompt_key][-1][1] + 1, updated, True)
                else:
                    assert migrated[prompt_key] == before[prompt_key]

            command.downgrade(config, "0021")
            for prompt_key, state, *_ in slots:
                expected = before[prompt_key]
                if state == "default":
                    version_id, version_no, content, _ = migrated[prompt_key][-1]
                    expected = [*expected, (version_id, version_no, content, False)]
                assert versions(prompt_key) == expected
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
def test_migration_backfills_history_and_preserves_diagnostics_on_rollback() -> None:
    assert TEST_DATABASE
    schema = f"execution_migration_{uuid4().hex}"
    env = {
        **os.environ,
        "DATABASE_URL": TEST_DATABASE,
        "AI_DB_SCHEMA": schema,
        "AI_SERVER_TOKEN": "migration-test-only-aaaaaaaaaaaaaaaa",
    }

    def migrate(command: str, revision: str) -> None:
        subprocess.run(
            [sys.executable, "-m", "alembic", command, revision],
            cwd=Path(__file__).resolve().parents[1], env=env, check=True, timeout=90,
        )

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        try:
            migrate("upgrade", "0011")
            history = [
                (1, 0, "", None, 0, None, None),
                (2, 1, "\u3000\x1c", None, 0, None, None),
                (3, 2, "", "EXECUTION_TEXT_EXPIRED", 1, 1, 2),
                (4, 3, "\u00a0", None, 2, None, 1),
                (2**62 + 11, 4, "\u3000字", None, 3, None, None),
            ]
            for row_id, status, answer, error, usage, input_tokens, output_tokens in history:
                connection.execute("""
                    INSERT INTO model_execution
                        (id, request_id, status, text, error, usage_status, input_tokens,
                         output_tokens, input_hash, finished_at)
                    OVERRIDING SYSTEM VALUE
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'fixture',
                            CASE WHEN %s >= 2 THEN now() END)
                """, (row_id, uuid4(), status, answer, error, usage, input_tokens, output_tokens, status))
            migrate("upgrade", "0012")
            rows = connection.execute("""
                SELECT id, finish_reason, is_body_committed, attempts IS NULL, usage_status
                FROM model_execution ORDER BY id
            """).fetchall()
            assert rows == [
                (1, None, False, True, 0), (2, None, False, True, 0),
                (3, 0, None, True, 1), (4, 0, None, True, 2), (2**62 + 11, 0, True, True, 3),
            ]
            checks = connection.execute("""
                SELECT conname, convalidated FROM pg_constraint
                WHERE conrelid = 'model_execution'::regclass
                  AND conname IN ('ck_execution_reason', 'ck_execution_body', 'ck_execution_attempts')
                ORDER BY conname
            """).fetchall()
            assert checks == [
                ("ck_execution_attempts", True), ("ck_execution_body", True), ("ck_execution_reason", True)
            ]
            with pytest.raises(CheckViolation, match="ck_execution_attempts"):
                connection.execute("UPDATE model_execution SET attempts='[]' WHERE id=1")
            with pytest.raises(CheckViolation, match="ck_execution_body"):
                connection.execute("UPDATE model_execution SET finish_reason=1 WHERE id=3")
            with pytest.raises(CheckViolation, match="ck_execution_reason"):
                connection.execute("UPDATE model_execution SET finish_reason=NULL WHERE id=3")
            connection.execute("UPDATE model_execution SET finish_reason=10, attempts='[]' WHERE id = %s", (2**62 + 11,))
            migrate("downgrade", "0011")
            connection.execute("""
                UPDATE model_execution SET status=2, text='旧写入器正文', finished_at=now() WHERE id=1
            """)
            migrate("upgrade", "0012")
            rows = connection.execute("""
                SELECT id, finish_reason, is_body_committed, attempts
                FROM model_execution WHERE id IN (1, %s) ORDER BY id
            """, (2**62 + 11,)).fetchall()
            assert rows == [(1, 0, True, None), (2**62 + 11, 10, True, [])]
            migrate("upgrade", "head")
            sources = connection.execute("SELECT sources FROM model_execution ORDER BY id").fetchall()
            assert sources == [([],)] * len(history)
        finally:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated PostgreSQL.")
@pytest.mark.parametrize("prior_revision", [None, "0013"])
def test_execution_lease_migration_from_empty_or_0013(prior_revision: str | None) -> None:
    assert TEST_DATABASE
    schema = f"execution_lease_{uuid4().hex}"
    env = {
        **os.environ,
        "DATABASE_URL": TEST_DATABASE,
        "AI_DB_SCHEMA": schema,
        "AI_SERVER_TOKEN": "migration-test-only-aaaaaaaaaaaaaaaa",
    }

    def upgrade(revision: str) -> None:
        subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", revision],
            cwd=Path(__file__).resolve().parents[1], env=env, check=True, timeout=90,
        )

    with Connection.connect(TEST_DATABASE, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        try:
            if prior_revision is not None:
                upgrade(prior_revision)
                connection.execute("""
                    INSERT INTO model_execution (
                        request_id, input_hash, status, text, input_tokens, output_tokens,
                        usage_status, finish_reason, finished_at, is_body_committed, attempts
                    )
                    VALUES (%s, 'fixture', 1, '尾段🙂', 12, NULL, 2, NULL, NULL, true, NULL),
                           (%s, 'fixture', 2, '终态', 5, 4, 1, 1, now(), true, '[]')
                """, (uuid4(), uuid4()))
            upgrade("head")
            assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == ("0022",)
            prompt_keys = connection.execute(
                "SELECT prompt_key FROM prompt_config WHERE active_version_id IS NOT NULL ORDER BY prompt_key"
            ).fetchall()
            assert prompt_keys == [("persona",), ("scope_policy",), ("tool_routing",)]
            rows = connection.execute("""
                SELECT status, error, finish_reason, text, usage_status, input_tokens, output_tokens,
                       worker_id, lease_expires_at, attempts, sources
                FROM model_execution ORDER BY id
            """).fetchall()
            if prior_revision is not None:
                assert rows == [
                    (4, "WORKER_LOST", 10, "尾段🙂", 2, 12, None, None, None, None, []),
                    (2, None, 1, "终态", 1, 5, 4, None, None, [], []),
                ]
            else:
                assert rows == []
            with pytest.raises(CheckViolation, match="ck_execution_owner"):
                connection.execute(
                    "INSERT INTO model_execution (request_id, input_hash) VALUES (%s, 'fixture')", (uuid4(),),
                )
            with pytest.raises(CheckViolation, match="ck_execution_owner"):
                connection.execute("""
                    INSERT INTO model_execution (request_id, input_hash, status, finish_reason, finished_at, worker_id)
                    VALUES (%s, 'fixture', 4, 10, now(), %s)
                """, (uuid4(), uuid4()))
            connection.execute("SET enable_seqscan TO off")
            plan = connection.execute("""
                EXPLAIN (COSTS OFF)
                SELECT id FROM model_execution WHERE status IN (0, 1) AND lease_expires_at <= now()
                ORDER BY lease_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
            """).fetchall()
            assert any("model_execution_active_lease_idx" in step for (step,) in plan)
            cleanup_plan = connection.execute("""
                EXPLAIN (COSTS OFF)
                SELECT id FROM model_execution
                WHERE finished_at < now() AND (text <> '' OR cardinality(sources) > 0)
                ORDER BY finished_at, id LIMIT 500
            """).fetchall()
            assert any("model_execution_pending_cleanup_idx" in step for (step,) in cleanup_plan)
        finally:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
