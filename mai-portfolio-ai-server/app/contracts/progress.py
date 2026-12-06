"""公开进度只使用服务端固定文案，模型字段不进入传输载荷。"""

from typing import Literal, Self
from unicodedata import category

from pydantic import Field, field_validator, model_validator

from app.contracts.wire import WireModel

ProgressKind = Literal["queued", "thinking", "tool"]
PROGRESS_LABELS: dict[ProgressKind, str] = {
    "queued": "正在排队等待",
    "thinking": "正在思考问题",
    "tool": "正在检索站内文章",
}


class Progress(WireModel):
    kind: ProgressKind
    label: str = Field(min_length=2, max_length=24)

    @field_validator("label", mode="before")
    @classmethod
    def strip_controls(cls, value: object) -> object:
        if isinstance(value, str):
            return "".join(char for char in value if category(char) not in {"Cc", "Cf", "Zl", "Zp"}).strip()
        return value

    @model_validator(mode="after")
    def require_public_label(self) -> Self:
        if self.label != PROGRESS_LABELS[self.kind]:
            raise ValueError("Unknown public progress label.")
        return self

    @classmethod
    def stage(cls, kind: ProgressKind) -> Self:
        return cls(kind=kind, label=PROGRESS_LABELS[kind])
