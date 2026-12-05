from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class QuoteSource(BaseModel):
    """访客提供的摘录元数据，仅用于理解用户上下文和选择公开查询。"""

    model_config = ConfigDict(extra="forbid")
    type: Literal["blog", "project", "page", "assistant"]
    title: str | None = Field(default=None, max_length=120)
    slug: str | None = Field(default=None, max_length=120)
