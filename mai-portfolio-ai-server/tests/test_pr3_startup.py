from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError
from pydantic_settings import SettingsError

from app.config import Settings


def test_conflicting_database_aliases_are_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/site_guide")
    monkeypatch.setenv("AI_DATABASE_URL", "postgresql://localhost/wrong_database")
    monkeypatch.setenv("AI_SERVER_TOKEN", "test-" * 8)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_explicit_production_cannot_load_development_dotenv(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings_file = tmp_path / "local-settings"
    settings_file.write_text(
        "DATABASE_URL=postgresql://localhost/dev_only\nAI_SERVER_TOKEN=" + "local-only-" * 4,
        encoding="utf-8",
    )
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("AI_DATABASE_URL", raising=False)
    monkeypatch.delenv("AI_SERVER_TOKEN", raising=False)
    monkeypatch.setenv("AI_ENVIRONMENT", "prod")

    with pytest.raises(ValidationError) as rejected:
        Settings(_env_file=settings_file)

    fields = {error["loc"][0] for error in rejected.value.errors(include_input=False)}
    assert "DATABASE_URL" in fields and "ai_server_token" in fields
    assert "dev_only" not in str(rejected.value)


def test_empty_environment_cannot_activate_production_from_dotenv(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_file = tmp_path / "local-settings"
    settings_file.write_text(
        "\n".join((
            "AI_ENVIRONMENT=prod",
            "DATABASE_URL=postgresql://localhost/site_guide",
            "AI_DB_SCHEMA=site_guide",
            "AI_SERVER_TOKEN=" + "test-only-" * 4,
            "CONFIG_ENCRYPTION_KEY=" + Fernet.generate_key().decode(),
            "JAVA_BACKEND_BASE_URL=http://localhost:9333",
            "KNOWLEDGE_SYNC_ENABLED=true",
            "KNOWLEDGE_RAG_ENABLED=true",
        )),
        encoding="utf-8",
    )
    monkeypatch.delenv("AI_DATABASE_URL", raising=False)
    monkeypatch.setenv("AI_ENVIRONMENT", "")

    with pytest.raises(SettingsError, match="must be selected explicitly"):
        Settings(_env_file=settings_file)
