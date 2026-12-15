"""监督已有常驻协程，进程停止时由 lifespan 统一取消。"""

import asyncio
import logging
from collections.abc import Coroutine
from typing import Any

from app.contracts.wire import ExecutionRejected

logger = logging.getLogger(__name__)
EXECUTION_TASKS = ("execution-lease-renewal", "execution-orphan-sweep", "execution-answer-cleanup")
KNOWLEDGE_TASK = "knowledge-worker"


class BackgroundHealth:
    def __init__(self, *, knowledge_enabled: bool) -> None:
        self.required = (*EXECUTION_TASKS, KNOWLEDGE_TASK) if knowledge_enabled else EXECUTION_TASKS
        self.tasks: dict[str, asyncio.Task[None]] = {}
        self.failures: dict[str, int] = {name: 0 for name in self.required}
        self.knowledge_started = False
        self.closing = False

    def start(self, name: str, operation: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(operation, name=name)
        self.tasks[name] = task
        task.add_done_callback(self._exited)

    def _exited(self, task: asyncio.Task[None]) -> None:
        error = None if task.cancelled() else task.exception()
        if not self.closing:
            reason = "cancelled" if task.cancelled() else type(error).__name__ if error else "returned"
            logger.error("ai_background_exited name=%s type=%s", task.get_name(), reason)

    def report(self, name: str, ok: bool) -> None:
        self.failures[name] = 0 if ok else self.failures[name] + 1
        if ok and name == KNOWLEDGE_TASK:
            self.knowledge_started = True

    def require_ready(self) -> None:
        for name in self.required:
            task = self.tasks.get(name)
            # 直接读 Task，避免 done callback 尚未调度时短暂返回就绪。
            if task is None or task.done() or self.failures[name] >= 2:
                raise ExecutionRejected(503, "BACKGROUND_UNAVAILABLE", name)
        if KNOWLEDGE_TASK in self.required and not self.knowledge_started:
            raise ExecutionRejected(503, "BACKGROUND_STARTING", KNOWLEDGE_TASK)
        if self.closing:
            raise ExecutionRejected(503, "SHUTTING_DOWN", "Service is shutting down.")

    async def stop(self) -> None:
        self.closing = True
        for task in self.tasks.values():
            task.cancel()
        await asyncio.gather(*self.tasks.values(), return_exceptions=True)
