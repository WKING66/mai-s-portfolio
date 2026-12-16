from pydantic.alias_generators import to_camel
from sqlmodel import SQLModel


class ExecutionRejected(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        self.status = status
        self.code = code
        self.message = message


class StreamDeadlineExceeded(ExecutionRejected):
    """生成等待预算耗尽，按流中断保存终态，禁止切候选。"""

    def __init__(self, phase: str) -> None:
        super().__init__(503, "MODEL_STREAM_INTERRUPTED", "模型输出已中断。")
        self.phase = phase


class WireModel(SQLModel):
    model_config = {
        "alias_generator": to_camel,
        "serialize_by_alias": True,
        "validate_by_name": True,
        "extra": "forbid",
    }
