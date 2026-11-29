"""校验 Java 知识投影，按双方约定计算摘要并生成可复用的有序切块。"""

import hashlib
import json
from dataclasses import dataclass

from pydantic import BaseModel, ConfigDict, ValidationError


class KnowledgeValidationError(ValueError):
    """投影、切块清单或已提交载荷不符合知识同步约定。"""


class ContentHashCollision(KnowledgeValidationError):
    """同一切块摘要对应不同正文，当前构建必须拒绝复用。"""


class DocumentProjection(BaseModel):
    """Java 提供的公开文档投影，严格校验字段类型和允许的字段集合。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    documentId: int
    title: str
    markdown: str
    publishedAt: str | None = None
    slug: str | None = None
    summary: str | None = None
    tags: list[str]


def canonical_value(value: object) -> object:
    """递归规范化参与摘要的投影值，略去对象中的空值字段。

    接受对象、字符串列表、字符串及整数和布尔值，其他值抛出 KnowledgeValidationError。
    """
    if isinstance(value, dict):
        return {key: canonical_value(item) for key, item in value.items() if item is not None}
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return value
    if isinstance(value, (str, int)):
        return value
    raise KnowledgeValidationError("Unsupported canonical projection value.")


def projection_hash(projection: dict[str, object]) -> str:
    """按 Java 约定对投影的规范 UTF-8 JSON 计算 SHA-256 十六进制摘要。

    投影须能规范化并编码为 UTF-8，否则抛出 KnowledgeValidationError 或 UnicodeError。
    """
    # 固定键排序、分隔符及 Unicode 编码，使 Python 可复算 Java 生成的投影摘要。
    encoded = json.dumps(
        canonical_value(projection), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True, slots=True)
class Chunk:
    """单个有序切块，摘要覆盖包含标题前缀在内的正文。"""

    ordinal: int
    text: str
    content_hash: bytes


CHUNK_CHARACTERS = 800
TITLE_CHARACTERS = 200


def projection_chunks(source_id: int, projection: dict[str, object]) -> list[Chunk]:
    """从文档投影生成从 0 编号的切块清单。

    投影的文档 ID 须匹配租约指向的 source_id。
    投影结构、身份或正文不合法时抛出 KnowledgeValidationError，UTF-8 编码异常向上抛出。
    """
    # 1. 校验文档投影与任务指向同一来源，并提取可检索正文。
    try:
        document = DocumentProjection.model_validate(projection)
    except ValidationError:
        raise KnowledgeValidationError("Invalid knowledge projection.") from None
    if document.documentId != source_id:
        raise KnowledgeValidationError("Projection document does not match the source.")
    content = "\n\n".join(filter(None, [
        document.summary, " · ".join(document.tags), document.markdown,
    ]))

    # 2. 按段落独立切块，移动段落或修改其他段落时仍能复用原向量。
    title = document.title.strip()[:TITLE_CHARACTERS]
    paragraphs = content.replace("\r\n", "\n").replace("\r", "\n").split("\n\n")
    texts = []
    for paragraph in paragraphs:
        paragraph = paragraph.strip()
        for offset in range(0, len(paragraph), CHUNK_CHARACTERS):
            piece = paragraph[offset:offset + CHUNK_CHARACTERS].strip()
            if piece:
                texts.append(f"{title}\n\n{piece}" if title else piece)
    if not texts and title:
        texts.append(title)
    if not texts or any("\0" in text for text in texts):
        raise KnowledgeValidationError("Empty or invalid knowledge content.")
    # 3. 对实际送去向量化的正文计算摘要，按当前段落顺序生成清单。
    return [Chunk(i, text, hashlib.sha256(text.encode("utf-8")).digest()) for i, text in enumerate(texts)]
