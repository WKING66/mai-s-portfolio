import ast
import subprocess
import sys
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

import pytest
from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, SecretStr, ValidationError
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import SQLModel

from app.gateway import public
from app.gateway.crypto import decrypt_provider_key, encrypt_provider_key
from app.service.model_errors import MODEL_ERRORS, model_error

APP = Path(__file__).resolve().parents[1] / "app"
GATEWAY = ("app", "gateway")
PUBLIC = (*GATEWAY, "public")
REPOSITORY = (*GATEWAY, "repository")
SDK_CONSUMERS = {
    ("app", "workflow", "chat_graph"),
    ("app", "workflow", "chat_context"),
    ("app", "service", "model_access"),
}


def from_base(node: ast.ImportFrom, module: tuple[str, ...]) -> tuple[str, ...]:
    name = tuple(node.module.split(".")) if node.module else ()
    if not node.level:
        return name
    return (*module[:-node.level], *name)


def imported_names(node: ast.Import | ast.ImportFrom, module: tuple[str, ...]) -> list[tuple[str, ...]]:
    if isinstance(node, ast.Import):
        return [tuple(alias.name.split(".")) for alias in node.names]
    base = from_base(node, module)
    # 展开 from app import gateway 和 from . import public，别名不影响解析。
    return [(*base, alias.name) for alias in node.names]


def public_import(node: ast.Import | ast.ImportFrom) -> bool:
    return (
        isinstance(node, ast.ImportFrom)
        and node.level == 0
        and node.module == "app.gateway.public"
        and all(alias.name in public.__all__ for alias in node.names)
    )


def repository_exports(tree: ast.Module) -> set[ast.ImportFrom]:
    allowed = set()
    for node in tree.body:
        if isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING":
            allowed.update(
                item for item in node.body
                if isinstance(item, ast.ImportFrom)
                and item.level == 1
                and item.module in {"repository.catalog", "repository.catalog_models"}
                and all(alias.name in public.__all__ for alias in item.names)
            )
        if isinstance(node, ast.FunctionDef) and node.name == "__getattr__":
            allowed.update(
                item for item in ast.walk(node)
                if isinstance(item, ast.ImportFrom)
                and item.level == 1
                and item.module == "repository"
                and all(alias.name in {"catalog", "catalog_models"} for alias in item.names)
            )
    return allowed


def gateway_import_allowed(target: tuple[str, ...], module: tuple[str, ...], is_export: bool) -> bool:
    if target[0] in {"tests", "fastapi", "pgvector"}:
        return False
    if target[0] in {"sqlalchemy", "sqlmodel"}:
        return module[:3] == REPOSITORY
    if target[0] == "app" and target[:2] != GATEWAY:
        return False
    if target == GATEWAY or target[:3] == PUBLIC:
        return False
    return target[:3] != REPOSITORY or module[:3] == REPOSITORY or is_export


def static_import_allowed(
    node: ast.Import | ast.ImportFrom, module: tuple[str, ...], is_export: bool,
) -> bool:
    for target in imported_names(node, module):
        root = target[0]
        if target[:2] == ("app", "provider"):
            return False
        if root in {"importlib", "builtins"} or target in {("app",), ("app", "*")}:
            return False
        if module[:2] == GATEWAY:
            if target[-1] == "*" or not gateway_import_allowed(target, module, is_export):
                return False
        elif target[:2] == GATEWAY and not public_import(node) or (root == "openai" or root.startswith("langchain_")) and module not in SDK_CONSUMERS:
            return False
    return True


def dynamic_import(node: ast.AST) -> bool:
    if isinstance(node, ast.Name):
        return node.id in {"__import__", "eval", "exec"}
    return isinstance(node, ast.Attribute) and node.attr in {"__import__", "import_module"}


def violations(source: str, module: tuple[str, ...]) -> list[int]:
    tree = ast.parse(source)
    exports = repository_exports(tree) if module == PUBLIC else set()
    failures = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            if not static_import_allowed(node, module, node in exports):
                failures.append(node.lineno)
        elif dynamic_import(node):
            failures.append(node.lineno)
    return failures


def test_removed_provider_package() -> None:
    assert not (APP / "provider").exists()
    for directory, folders, files in APP.parent.walk():
        folders[:] = [name for name in folders if not name.startswith(".")]
        for name in files:
            if name.endswith(".py"):
                assert_no_provider_import(directory / name)


def assert_no_provider_import(path: Path) -> None:
    relative = path.relative_to(APP.parent)
    module = relative.with_suffix("").parts
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            assert all(name[:2] != ("app", "provider") for name in imported_names(node, module)), path


def test_gateway_dependency_boundaries() -> None:
    assert not {
        path.relative_to(APP).as_posix(): invalid
        for path in APP.rglob("*.py")
        # 把 __init__ 视作包内模块，保证相对导入层数按所在包计算。
        if (invalid := violations(path.read_text(encoding="utf-8"), ("app", *path.relative_to(APP).with_suffix("").parts)))
    }
    assert (APP / "gateway/__init__.py").read_bytes() == b""
    assert (APP / "gateway/repository/__init__.py").read_bytes() == b""


@pytest.mark.parametrize(("module", "source", "allowed"), [
    ("app.gateway.__init__", "from .. import config as settings", False),
    ("app.gateway.contracts", "from . import public as facade", False),
    ("app.gateway.contracts", "from app import gateway as parent", False),
    ("app.gateway.contracts", "import app.gateway as parent", False),
    ("app.gateway.contracts", "from .repository import catalog", False),
    ("app.gateway.contracts", "if TYPE_CHECKING:\n    import sqlalchemy as sa", False),
    ("app.gateway.model_probe", "def local():\n    from app import storage", False),
    ("app.gateway.wallet_reader", "import pgvector as v", False),
    ("app.gateway.wallet_reader", "from fastapi import Depends", False),
    ("app.gateway.wallet_reader", "from tests import helpers", False),
    ("app.gateway.contracts", "from . import crypto", True),
    ("app.gateway.repository.catalog", "from ..contracts import Candidate", True),
    ("app.gateway.repository.catalog_models", "from sqlmodel import SQLModel", True),
    ("app.gateway.public", "from .repository import catalog", False),
    ("app.gateway.public", "if TYPE_CHECKING:\n    from .repository.catalog import load_candidates", True),
    ("app.main", "from app import provider as old", False),
    ("app.service.execution", "from openai import APIError", False),
    ("app.chat_timing", "import langchain_core as sdk", False),
    ("app.main", "import app as parent", False),
    ("app.main", "from app import *", False),
    ("app.main", "from app import gateway as g", False),
    ("app.main", "import app.gateway.public as p", False),
    ("app.main", "from .gateway.public import Candidate", False),
    ("app.main", "from app.gateway.public import *", False),
    ("app.main", "from app.gateway.public import unknown as Candidate", False),
    ("app.main", "from app.gateway.public import Candidate as Choice", True),
    ("app.main", "from app.gateway_extra import helper", True),
    ("app.main", "from langchain_openai import ChatOpenAI", False),
    ("app.main", "from importlib import import_module as load", False),
    ("app.gateway.contracts", "load = __import__", False),
    ("app.main", "if TYPE_CHECKING:\n    from app.gateway import public", False),
])
def test_boundary_examples(module: str, source: str, allowed: bool) -> None:
    assert (not violations(source, tuple(module.split(".")))) is allowed


def run_cold_process(source: str) -> None:
    result = subprocess.run(
        [sys.executable, "-c", source], cwd=APP.parent, capture_output=True, text=True, check=False,
    )
    assert result.returncode == 0, result.stderr


def test_runtime_and_ops_import_with_storage_blocked() -> None:
    # 白盒进程用独立清单取出每个轻量依赖，避免事先导入 ORM 掩盖传递依赖。
    run_cold_process("""
import importlib.abc
import sys

def blocked(name):
    return name.split('.')[0] in {'sqlalchemy', 'sqlmodel', 'pgvector'} or name.startswith('app.gateway.repository')

class NoStorage(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, *args):
        if blocked(fullname):
            raise AssertionError(fullname)

sys.meta_path.insert(0, NoStorage())
from pydantic import SecretStr
from app.gateway.public import (
    CandidatePlan, ChatRequest, ChatReason, ChatFailure, ChatError, extract_cached_tokens,
    MAX_ATTEMPTS, MODEL_RESPONSE_TIMEOUT, SAFE_PROVIDER_CODES, ApiProtocol, AttemptHooks,
    AttemptMilestone, AttemptOutcome, AttemptSummary, Candidate, ChatParameters, EmbeddingBatchResponse,
    EmbeddingParameters, EmbeddingProtocolError, EmbeddingUnavailable, GatewayError, GatewayErrorReason,
    GatewayWireModel, ModelRouting, ModelType, NextAction, RouteType, can_retry, chat_extra_body,
    WALLET_READ_TIMEOUT, ModelProbeView, ProbeTarget, WalletBalance, WalletProvider,
    WalletReader, WalletView, WalletsView, probe_provider, provider_http_client, validate_provider_url,
)
from app.gateway import public

candidate = Candidate(1, 2, 3, 'fixture', 'https://example.test/v1', SecretStr('fixture'), {})
assert candidate.revision_key == (1, 2, 3)
assert EmbeddingBatchResponse(candidate, [[1.0]]).candidate is candidate
assert AttemptSummary(AttemptOutcome.SUCCEEDED).next_action is NextAction.STOP
namespace = dict(globals())
assert set(public.__all__) - set(public._CATALOG_MODELS) - set(public._CATALOG_OPERATIONS) <= namespace.keys()
assert not any(blocked(name) for name in sys.modules)
""")


def test_repository_exports_load_the_same_metadata_once() -> None:
    run_cold_process("""
import sys
from app.gateway import public
assert 'sqlmodel' not in sys.modules
from app.gateway.public import ModelConfig, ModelProvider, ModelRoute, ModelWrite, load_candidates
from app.gateway.repository import catalog, catalog_models
from sqlmodel import SQLModel

assert ModelWrite is catalog_models.ModelWrite
assert load_candidates is catalog.load_candidates
tables = {ModelConfig, ModelProvider, ModelRoute}
assert set(SQLModel.metadata.tables) == {'model_provider', 'model_config', 'model_route'}
assert all(SQLModel.metadata.tables[model.__tablename__] is model.__table__ for model in tables)
assert len(public.__all__) == len(set(public.__all__))
assert all(hasattr(public, name) for name in public.__all__)
assert not hasattr(public, 'unknown')
assert not hasattr(public, 'ChatOpenAI')
""")
    assert all("extend_existing" not in path.read_text(encoding="utf-8")
               for path in (APP / "gateway/repository").glob("*.py"))


def test_wire_bases_and_sqlmodel_features() -> None:
    from app.gateway.repository.catalog_models import CatalogWireModel

    assert public.GatewayWireModel.__bases__ == (BaseModel,)
    assert CatalogWireModel.__bases__ == (SQLModel,)
    assert public.ModelConfig.metadata is SQLModel.metadata
    assert isinstance(public.ModelConfig.__table__.c.config.type, JSONB)
    provider = public.ModelProvider.model_validate({
        "title": "fixture", "providerCode": "fixture", "baseUrl": "https://example.test",
        "apiProtocol": 1,
    }, update={"api_key": "opaque"})
    provider.sqlmodel_update({"revision": 2})
    assert provider.revision == 2
    assert provider.api_key == "opaque"
    assert "apiKey" not in provider.model_dump()
    assert "api_key" not in provider.model_dump(by_alias=False)


@pytest.mark.parametrize(("model_type", "config", "expected"), [
    (1, {}, {"maxOutputTokens": 1024, "enableThink": None}),
    (1, {"max_output_tokens": 32767, "enable_think": False}, {"maxOutputTokens": 32767, "enableThink": False}),
    (2, {}, {"dimensions": None}),
    (2, {"dimensions": 1}, {"dimensions": 1}),
])
def test_catalog_nested_parameters_read_both_alias_styles(model_type: int, config: dict, expected: dict) -> None:
    dto = public.ModelWrite.model_validate({
        "model_provider_id": 1, "model_key": "fixture", "modelNickname": "Fixture",
        "modelType": model_type, "config": config,
    })
    snake = dto.model_dump(by_alias=False)
    camel = dto.model_dump(by_alias=True)
    assert dto.model_dump() == camel
    assert camel["config"] == expected
    assert public.ModelWrite.model_validate(snake) == public.ModelWrite.model_validate(camel) == dto
    assert public.ModelWrite.model_validate_json(dto.model_dump_json()) == dto
    snake.pop("expected_revision")
    view = public.ModelView.model_validate({
        **snake, "id": 2, "revision": 0, "config": dto.config,
    })
    assert view.model_dump()["config"] == expected


@pytest.mark.parametrize(("model_type", "config"), [
    (1, {"dimensions": 4}),
    (2, {"maxOutputTokens": 1024}),
    (1, {"maxOutputTokens": "1024"}),
    (1, {"maxOutputTokens": 0}),
    (1, {"maxOutputTokens": 32768}),
    (1, {"enableThink": "false"}),
    (1, {"extraField": True}),
    (2, {"dimensions": "4"}),
    (2, {"dimensions": 0}),
    (2, {"dimensions": True}),
    (99, {}),
])
def test_invalid_parameters_are_value_errors(model_type: int, config: dict) -> None:
    with pytest.raises(ValidationError):
        public.ModelWrite.model_validate({
            "modelProviderId": 1, "modelKey": "fixture", "modelNickname": "Fixture",
            "modelType": model_type, "config": config,
        })


def test_wallet_decimal_and_datetime_wire_shape() -> None:
    wallet = public.WalletView(
        provider_code="fixture", wallet_key=None, provider_ids=[1], status="available",
        balances=[public.WalletBalance(currency="CNY", total_balance=Decimal("0.1200"))],
        queried_at=datetime(2026, 1, 1, tzinfo=UTC),
    )
    assert wallet.model_dump(mode="json") == {
        "providerCode": "fixture", "walletKey": None, "providerIds": [1], "status": "available",
        "balances": [{"currency": "CNY", "totalBalance": "0.1200"}], "queriedAt": "2026-01-01T00:00:00Z",
    }
    assert public.WalletView.model_validate_json(wallet.model_dump_json(by_alias=False)) == wallet


def test_fernet_wire_compatibility() -> None:
    legacy = Fernet(Fernet.generate_key())
    key = SecretStr(Fernet.generate_key().decode("utf-8"))
    old = Fernet(key.get_secret_value())
    plaintext = "用作编码验收的 fixture"
    old_token = old.encrypt(plaintext.encode("utf-8")).decode("utf-8")
    assert decrypt_provider_key(key, old_token).get_secret_value() == plaintext
    new_token = encrypt_provider_key(key, SecretStr(plaintext))
    assert old.decrypt(new_token.encode("utf-8")).decode("utf-8") == plaintext
    with pytest.raises(InvalidToken):
        legacy.decrypt(new_token.encode("utf-8"))
    with pytest.raises(InvalidToken):
        decrypt_provider_key(SecretStr(Fernet.generate_key().decode("utf-8")), old_token)
    with pytest.raises(InvalidToken):
        decrypt_provider_key(key, "damaged")


@pytest.mark.parametrize(("reason", "status", "code", "message"), [
    ("config_revision_conflict", 409, "REVISION_CONFLICT", "配置已被修改，请刷新后重试。"),
    ("route_revision_conflict", 409, "REVISION_CONFLICT", "执行链已被修改，请刷新后重试。"),
    ("catalog_conflict", 409, "CATALOG_CONFLICT", "供应商名称或模型配置已存在。"),
    ("provider_has_models", 409, "PROVIDER_HAS_MODELS", "请先删除供应商下的全部模型配置。"),
    ("provider_not_found", 404, "PROVIDER_NOT_FOUND", "供应商配置不存在。"),
    ("provider_domain_key_required", 422, "PROVIDER_KEY_REQUIRED", "更换域名时请填写供应商密钥。"),
    ("route_provider_key_required", 422, "PROVIDER_KEY_REQUIRED", "请先为供应商配置密钥。"),
    ("model_not_found", 404, "MODEL_NOT_FOUND", "模型配置不存在。"),
    ("route_member_not_found", 422, "MODEL_NOT_FOUND", "执行链包含不存在的模型配置。"),
    ("model_in_route", 409, "MODEL_IN_ROUTE", "请先移出执行链，再停用模型或变更其能力类型。"),
    ("embedding_route_mismatch", 422, "EMBEDDING_ROUTE_MISMATCH", "向量链候选的模型 ID 和有效维度必须与主配置一致。"),
    ("route_type_mismatch", 422, "ROUTE_TYPE_MISMATCH", "候选模型能力与执行链不匹配。"),
    ("provider_not_ready", 422, "PROVIDER_NOT_READY", "请先配置候选模型的供应商接入。"),
])
def test_model_error_translation(reason: str, status: int, code: str, message: str) -> None:
    assert set(MODEL_ERRORS) == set(public.GatewayErrorReason)
    error = model_error(public.GatewayError(public.GatewayErrorReason(reason)))
    assert (error.status, error.code, error.message) == (status, code, message)


def test_model_error_translation_for_deletion_with_route_types() -> None:
    error = model_error(public.GatewayError(
        public.GatewayErrorReason.MODEL_IN_ROUTE, route_types=(public.RouteType.CHAT_REPLY, public.RouteType.EMBEDDING),
    ))
    assert (error.status, error.code, error.message) == (409, "MODEL_IN_ROUTE", "请先将模型从执行链移出，再删除模型。")
