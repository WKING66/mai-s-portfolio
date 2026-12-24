import asyncio
import hashlib
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import IntEnum
from random import uniform
from typing import Literal, cast
from uuid import UUID, uuid4

from pydantic import AwareDatetime, field_validator, model_validator
from pydantic import Field as ValidationField
from sqlalchemy import (
    BigInteger,
    ColumnElement,
    DateTime,
    SmallInteger,
    Text,
    Update,
    any_,
    bindparam,
    case,
    false,
    func,
    insert,
    literal_column,
    update,
)
from sqlalchemy import text as sql_text
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlmodel import Field, SQLModel, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.chat_timing import ChatTiming
from app.contracts.execution_diagnostics import ExecutionDiagnostics, FinishReason
from app.contracts.progress import Progress
from app.contracts.quote import QuoteSource
from app.contracts.wire import ExecutionRejected, StreamDeadlineExceeded, WireModel
from app.service.background import BackgroundHealth
from app.service.model_access import UpstreamStreamError
from app.service.prompt_catalog import PromptSnapshot
from app.storage.database import CONTROL_TIMEOUT, Sessions, short_transaction
from app.workflow.chat_graph import ConfiguredChat, HistoryEntry, align_citations
from app.workflow.citation_protocol import CitationProtocol

logger = logging.getLogger(__name__)


class ExecutionCode(IntEnum):
    ACCEPTED = 0
    RUNNING = 1
    COMPLETED = 2
    FAILED = 3
    INTERRUPTED = 4


ACTIVE_CODES = (ExecutionCode.ACCEPTED, ExecutionCode.RUNNING)
ACTIVE = ("accepted", "running")
LEASE_SECONDS = 120.0
RENEW_INTERVAL = 20.0
LEASE_MARGIN = 5.0
SWEEP_INTERVAL = 60.0
SWEEP_BATCH_SIZE = 100
SHUTDOWN_GRACE = 10.0
SSE_FAILURE_BUDGET = 8.0


async def lock_submission(session: AsyncSession, request_id: UUID) -> None:
    # 截止后查无记录会触发网站释放个人额度，负查必须等待原受理事务提交或回滚。
    await session.exec(
        select(func.pg_advisory_xact_lock(317342, func.hashtext(str(request_id))))
    )


def log_database_unavailable(operation: str, error: BaseException) -> None:
    """记录数据库异常类型，不输出 SQL 参数。"""
    sqlstate = getattr(error.orig, "sqlstate", None) if isinstance(error, DBAPIError) else None
    logger.warning("execution_db_unavailable operation=%s type=%s sqlstate=%s", operation, type(error).__name__, sqlstate)


def database_unavailable(operation: str, error: BaseException) -> ExecutionRejected:
    """将数据库或等待超时映射为可重试的控制面错误。"""
    log_database_unavailable(operation, error)
    return ExecutionRejected(503, "DEPENDENCY_UNAVAILABLE", "Chat storage is unavailable.")


@asynccontextmanager
async def control_budget(operation: str) -> AsyncIterator[None]:
    try:
        async with asyncio.timeout(CONTROL_TIMEOUT):
            yield
    except (SQLAlchemyError, TimeoutError) as error:
        raise database_unavailable(operation, error) from error


class SubmitExecution(WireModel):
    request_id: UUID
    question: str = ValidationField(min_length=1, max_length=300, pattern=r"\S")
    quote: str | None = ValidationField(default=None, max_length=200)
    source: QuoteSource | None = None
    history: list[HistoryEntry] = ValidationField(max_length=10)
    accept_before: AwareDatetime

    @model_validator(mode="before")
    @classmethod
    def ignore_source_without_quote(cls, data: object) -> object:
        if isinstance(data, dict):
            quote = data.get("quote")
            if quote is None or (isinstance(quote, str) and not quote.strip()):
                return {**data, "source": None}
        return data

    @field_validator("quote")
    @classmethod
    def normalize_quote(cls, quote: str | None) -> str | None:
        return quote.replace("\r\n", "\n").replace("\r", "\n") if quote and quote.strip() else None


class ExecutionError(WireModel):
    code: str
    message: str
    request_id: UUID | None = None


ExecutionStatus = Literal["accepted", "running", "completed", "failed", "interrupted"]


class Accepted(WireModel):
    execution_id: str
    status: ExecutionStatus


class ExecutionFields(Accepted):
    request_id: UUID = Field(unique=True)
    text: str = Field(sa_type=Text, sa_column_kwargs={"server_default": ""})


class Execution(SQLModel, table=True):
    __tablename__ = "model_execution"  # pyright: ignore[reportAssignmentType]
    id: int | None = Field(default=None, primary_key=True, sa_type=BigInteger)
    request_id: UUID = Field(unique=True)
    status: int = Field(sa_type=SmallInteger)
    input_hash: str = Field(sa_type=Text)
    text: str = Field(default="", sa_type=Text)
    sources: list[str] = Field(
        default_factory=list, sa_type=ARRAY(Text()),
        sa_column_kwargs={"server_default": sql_text("'{}'::text[]")},
    )
    error: str | None = Field(default=None, sa_type=Text)
    finish_reason: int | None = Field(default=None, sa_type=SmallInteger)
    is_body_committed: bool | None = Field(
        default=False, nullable=True, sa_column_kwargs={"server_default": false()},
    )
    attempts: list[dict[str, int | bool]] | None = Field(
        default=None, sa_type=JSONB(none_as_null=True),
    )
    input_tokens: int | None = Field(default=None, sa_type=BigInteger)
    output_tokens: int | None = Field(default=None, sa_type=BigInteger)
    usage_status: int = Field(default=0, sa_type=SmallInteger)
    created_at: datetime | None = Field(
        default=None,
        nullable=False,
        sa_type=DateTime(timezone=True),
        sa_column_kwargs={"server_default": func.now()},
    )
    finished_at: datetime | None = Field(default=None, sa_type=DateTime(timezone=True))
    worker_id: UUID | None = Field(default=None)
    lease_expires_at: datetime | None = Field(default=None, sa_type=DateTime(timezone=True))


class Snapshot(ExecutionFields):
    sources: list[str] = Field(default_factory=list)
    error: ExecutionError | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    usage_status: int = 0
    public_progress: Progress | None = ValidationField(default=None, exclude_if=lambda value: value is None)


class Delta(WireModel):
    offset: int
    text: str


class Sources(WireModel):
    sources: list[str]


BODY_FLUSH_INTERVAL = 0.225
BODY_FLUSH_BYTES = 256


@dataclass
class BodyBatch:
    timing: ChatTiming | None
    graph: ConfiguredChat
    sources: list[str] = field(default_factory=list)
    progress: list[Progress] = field(default_factory=list)
    status: ExecutionCode = ExecutionCode.ACCEPTED
    lease_deadline: float = 0.0
    renew_after: float = 0.0
    lease_timer: asyncio.TimerHandle | None = None
    lost: bool = False
    committed: bool = False
    persisted_length: int = 0
    changed: asyncio.Condition = field(default_factory=asyncio.Condition)
    parts: list[str] = field(default_factory=list)
    size: int = 0
    deadline: float = 0.0
    closed: bool = False

    @property
    def diagnostics(self) -> ExecutionDiagnostics:
        return self.graph.diagnostics

    def record_progress(self, progress: Progress) -> None:
        if not self.committed and progress not in self.progress:
            self.progress.append(progress)


def report_background(health: BackgroundHealth | None, name: str, success: bool) -> None:
    if health is not None:
        health.report(name, success)


def stream_failure_reason(committed: bool, reason: FinishReason | None) -> FinishReason:
    if reason == FinishReason.STREAM_INTERRUPTED and not committed:
        return FinishReason.UNAVAILABLE
    return reason or (FinishReason.STREAM_INTERRUPTED if committed else FinishReason.INTERNAL_ERROR)


class Executions:
    """受理并执行本实例拥有的对话，持久化快照供任意实例读取。"""

    def __init__(
        self,
        sessions: Sessions,
        build_configured: Callable[[AsyncSession], Awaitable[tuple[ConfiguredChat, str | PromptSnapshot] | None]],
        *,
        concurrency: int,
        queue_limit: int,
        chat_timing_enabled: bool = False,
        stream_total_seconds: float = 180,
    ) -> None:
        self.sessions = sessions
        self.worker_id = uuid4()
        self.accepting = True
        self.build_configured = build_configured
        self.capacity = concurrency + queue_limit
        self.chat_timing_enabled = chat_timing_enabled
        self.stream_total_seconds = stream_total_seconds
        self.workers = asyncio.Semaphore(concurrency)
        self.submissions = asyncio.Lock()
        self.submission_waiters = 0
        self.submission_limit = max(4, min(self.capacity * 2, 32))
        self.tasks: dict[int, asyncio.Task[None]] = {}
        self.body_batches: dict[int, BodyBatch] = {}

    async def close(self) -> None:
        """拒绝新受理，留出宽限期完成当前执行及本实例余下任务的尾段。"""
        self.accepting = False
        loop = asyncio.get_running_loop()
        deadline = loop.time() + SHUTDOWN_GRACE
        finalize_budget = min(2.0, SHUTDOWN_GRACE / 2)
        # 已在提交中的请求可完成登记，随后一起进入宽限期。
        async with self.submissions:
            tasks = tuple(self.tasks.values())
        if not tasks:
            return
        try:
            _, pending = await asyncio.wait(tasks, timeout=max(0, deadline - finalize_budget - loop.time()))
            if not pending:
                return
            async with asyncio.timeout_at(deadline):
                await asyncio.gather(*(
                    self.interrupt_owned(execution_id, self.body_batches[execution_id], FinishReason.WORKER_LOST)
                    for execution_id, task in self.tasks.items() if task in pending
                ), return_exceptions=True)
        except TimeoutError:
            logger.warning("execution_shutdown_grace_expired pending=%s", len(self.tasks))
        finally:
            # 未能写入的记录保留已确认快照，之后由到期收尾处理。
            for task in self.tasks.values():
                if not task.done() and not task.cancelling():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def expire_answers(self) -> None:
        # AI 的正文及来源只用于短期恢复。请求标识和账本独立保留，避免清理后重复收费。
        cutoff = datetime.now(UTC) - timedelta(days=1)
        batch_size = 500
        for _ in range(20):
            async with short_transaction(self.sessions, "expire_answers") as session:
                ids = (
                    select(col(Execution.id))
                    .where(
                        col(Execution.finished_at) < cutoff,
                        # 固定谓词与 0015 的部分索引一致，准备语句也能使用该索引。
                        sql_text("(text <> '' OR cardinality(sources) > 0)"),
                    )
                    .order_by(col(Execution.finished_at), col(Execution.id))
                    .limit(batch_size)
                    .with_for_update(skip_locked=True)
                )
                cleared = await session.exec(
                    update(Execution)
                    .where(col(Execution.id).in_(ids))
                    .values(
                        text="",
                        sources=[],
                        error=case(
                            (col(Execution.status) == ExecutionCode.COMPLETED, "EXECUTION_TEXT_EXPIRED"),
                            else_=col(Execution.error),
                        ),
                    )
                    .returning(col(Execution.id))
                )
                count = len(cleared.scalars().all())
            if count < batch_size:
                return

    @asynccontextmanager
    async def submission_slot(self) -> AsyncIterator[None]:
        """限制等待受理的请求数和排队时间，查询不占用此锁。"""
        if not self.accepting or self.submission_waiters >= self.submission_limit:
            logger.warning("execution_submission_unavailable waiters=%s", self.submission_waiters)
            raise ExecutionRejected(503, "DEPENDENCY_UNAVAILABLE", "Chat acceptance is unavailable.")
        self.submission_waiters += 1
        try:
            async with asyncio.timeout(0.75):
                await self.submissions.acquire()
            try:
                if not self.accepting:
                    raise ExecutionRejected(503, "DEPENDENCY_UNAVAILABLE", "Chat acceptance is unavailable.")
                yield
            finally:
                self.submissions.release()
        finally:
            self.submission_waiters -= 1

    @staticmethod
    async def check_acceptance(session: AsyncSession, accept_before: datetime) -> None:
        # clock_timestamp 按实际时间判断，包含等待咨询锁和读取配置的耗时。
        if await session.scalar(select(func.clock_timestamp() >= accept_before)):
            raise ExecutionRejected(409, "ACCEPTANCE_EXPIRED", "Submission expired.")

    @staticmethod
    def lease_expiry() -> ColumnElement[datetime]:
        return func.now() + timedelta(seconds=LEASE_SECONDS)

    def renewed_expiry(self) -> ColumnElement[datetime]:
        # 正文追加和心跳事务可以并发，较早开始的事务不能缩短已确认的数据库租期。
        return func.greatest(col(Execution.lease_expires_at), self.lease_expiry())

    async def _previous_submission(
        self, session: AsyncSession, request: SubmitExecution, input_hash: str,
    ) -> Snapshot | None:
        # 1. 先查已受理记录。过期后的合法重试也必须取到原记录。
        await lock_submission(session, request.request_id)
        previous = (await session.exec(
            select(Execution).where(col(Execution.request_id) == request.request_id)
        )).one_or_none()
        if previous is not None:
            if previous.input_hash != input_hash:
                raise ExecutionRejected(409, "REQUEST_CONFLICT", "Request ID is in use.")
            return self.snapshot(previous)
        return None

    async def submit(self, request: SubmitExecution) -> Snapshot:
        """在请求锁内去重并提交租约，随后才调度本实例的任务。"""
        # 无摘录的旧请求继续使用原散列，可恢复升级前已受理的执行。
        payload = request.model_dump_json(exclude={"request_id", "accept_before"}, exclude_none=True)
        input_hash = hashlib.sha256(payload.encode()).hexdigest()
        loop = asyncio.get_running_loop()
        async with control_budget("submit"), self.submission_slot():
            started = loop.time()
            async with short_transaction(self.sessions, "submit") as session:
                previous = await self._previous_submission(session, request, input_hash)
                if previous is not None:
                    return previous

                # 2. 固定受理时的模型及三槽位提示词快照。读配置耗时计入同一受理窗口。
                await self.check_acceptance(session, request.accept_before)
                configured = await self.build_configured(session)
                await self.check_acceptance(session, request.accept_before)
                if configured is None:
                    raise ExecutionRejected(503, "MODEL_UNAVAILABLE", "Chat is unavailable.")
                if len(self.tasks) >= self.capacity:
                    raise ExecutionRejected(429, "CAPACITY_EXHAUSTED", "Chat is busy.")
                graph, raw_prompts = configured
                prompts = PromptSnapshot(persona=raw_prompts) if isinstance(raw_prompts, str) else raw_prompts
                execution_id = await session.scalar(
                    insert(Execution).values(
                        request_id=request.request_id,
                        input_hash=input_hash,
                        status=ExecutionCode.ACCEPTED,
                        worker_id=self.worker_id,
                        lease_expires_at=self.lease_expiry(),
                    ).returning(col(Execution.id))
                )
                assert execution_id is not None

            # 3. 只有提交得到确认才允许派发。回包丢失后的重试可按请求编号找到记录。
            timing = ChatTiming(request.request_id, execution_id) if self.chat_timing_enabled else None
            body = BodyBatch(timing, graph)
            self.body_batches[execution_id] = body
            task = asyncio.create_task(self.run(execution_id, request, prompts, body))
            self.tasks[execution_id] = task
            self.confirm_lease(execution_id, body, started)

            def on_done(finished: asyncio.Task[None]) -> None:
                if body.lease_timer is not None:
                    body.lease_timer.cancel()
                self.tasks.pop(execution_id, None)
                self.body_batches.pop(execution_id, None)
                if timing is not None:
                    timing.log_finished(finished.cancelled())
                if not finished.cancelled() and (error := finished.exception()) is not None:
                    logger.error("execution_task_exited id=%s type=%s", execution_id, type(error).__name__)

            task.add_done_callback(on_done)
        return Snapshot(
            request_id=request.request_id, execution_id=str(execution_id), status="accepted", text="",
            public_progress=Progress.stage("queued"),
        )

    def snapshot(self, row: Execution) -> Snapshot:
        """将持久化执行行组装为对外快照；进行中轮次叠加本实例内存中的最新公开进度。"""
        error = None
        if row.error:
            error = ExecutionError(code=row.error, message="Chat could not finish.", request_id=row.request_id)
        progress = None
        if row.status == ExecutionCode.ACCEPTED:
            progress = Progress.stage("queued")
        elif row.status == ExecutionCode.RUNNING and row.id is not None:
            body = self.body_batches.get(row.id)
            if body is not None and body.progress:
                progress = body.progress[-1]
        return Snapshot(
            execution_id=str(row.id),
            request_id=row.request_id,
            status=cast(ExecutionStatus, ExecutionCode(row.status).name.lower()),
            text=row.text,
            sources=row.sources,
            error=error,
            input_tokens=row.input_tokens,
            output_tokens=row.output_tokens,
            usage_status=row.usage_status,
            public_progress=progress,
        )

    async def get(self, execution_id: int) -> Snapshot:
        """按主键只读取已提交快照，供普通查询与 SSE 订阅使用。"""
        async with control_budget("get"), short_transaction(self.sessions, "get") as session:
            row = await session.get(Execution, execution_id)
            if row is None:
                raise ExecutionRejected(404, "EXECUTION_NOT_FOUND", "Execution not found.")
            return self.snapshot(row)

    async def get_by_request(self, request_id: UUID, accept_before: datetime | None = None) -> Snapshot:
        """在主库受理锁内读取执行。负查可按同一数据库时钟确认受理窗口结束。"""
        async with control_budget("get_by_request"), short_transaction(self.sessions, "get_by_request") as session:
            await lock_submission(session, request_id)
            result = (await session.exec(select(Execution, self.lease_expired()).where(
                col(Execution.request_id) == request_id,
            ))).one_or_none()
            if result is not None:
                row, expired = result
                if row.status in ACTIVE_CODES and expired:
                    row = await self.settle_orphan(session, row)
                return self.snapshot(row)
            if accept_before is not None:
                await self.check_acceptance(session, accept_before)
            raise ExecutionRejected(404, "EXECUTION_NOT_FOUND", "Execution not found.")

    @staticmethod
    def lease_expired() -> ColumnElement[bool]:
        return col(Execution.lease_expires_at) <= func.now()

    @staticmethod
    def active_status() -> ColumnElement[bool]:
        # 与部分索引使用同一固定谓词，PostgreSQL 通用计划也能识别。
        return col(Execution.status).in_((literal_column("0"), literal_column("1")))

    def owned_lease(self) -> tuple[ColumnElement[bool], ...]:
        # now() 固定在事务开始。锁等待后也要拒绝恰好到期的写入。
        return (
            col(Execution.worker_id) == self.worker_id,
            col(Execution.lease_expires_at) > func.now(),
            col(Execution.lease_expires_at) > func.clock_timestamp(),
        )

    def owned_execution(self, execution_id: int, status: ExecutionCode) -> tuple[ColumnElement[bool], ...]:
        return (col(Execution.id) == execution_id, col(Execution.status) == status, *self.owned_lease())

    @staticmethod
    def orphan_values() -> dict[str, object]:
        return {
            "status": ExecutionCode.INTERRUPTED,
            "error": "WORKER_LOST",
            "finish_reason": FinishReason.WORKER_LOST,
            "finished_at": func.now(),
            "worker_id": None,
            "lease_expires_at": None,
            # 只结束仍待汇总的记账状态，已有 Token 和诊断原样保留。
            "usage_status": case((col(Execution.usage_status) == 0, 3), else_=col(Execution.usage_status)),
        }

    async def settle_orphan(self, session: AsyncSession, row: Execution) -> Execution:
        """仅收尾租约已过期的活动记录，竞争失败时重新读取持久化结果。"""
        updated = (await session.exec(
            update(Execution)
            .where(col(Execution.id) == row.id, self.active_status(), self.lease_expired())
            .values(**self.orphan_values())
            .returning(Execution)
            .execution_options(populate_existing=True, synchronize_session=False)
        )).scalars().one_or_none()
        if updated is not None:
            if updated.text or updated.sources:
                cleaned, sources = align_citations(updated.text, updated.sources)
                if cleaned != updated.text or sources != updated.sources:
                    updated.text, updated.sources = cleaned, sources
            return updated
        await session.refresh(row)
        return row

    async def sweep_expired(self, health: BackgroundHealth | None = None) -> None:
        """低频分批中断已过期执行，其他实例持锁的记录留给后续循环。"""
        while True:
            await asyncio.sleep(SWEEP_INTERVAL)
            try:
                async with short_transaction(self.sessions, "sweep_expired") as session:
                    ids = (
                        select(col(Execution.id))
                        .where(self.active_status(), self.lease_expired())
                        .order_by(col(Execution.lease_expires_at), col(Execution.id))
                        .limit(SWEEP_BATCH_SIZE)
                        .with_for_update(skip_locked=True)
                    )
                    interrupted = (await session.exec(
                        update(Execution).where(col(Execution.id).in_(ids))
                        .values(**self.orphan_values()).returning(Execution)
                    )).scalars().all()
                    for row in interrupted:
                        if row.text or row.sources:
                            cleaned, sources = align_citations(row.text, row.sources)
                            if cleaned != row.text or sources != row.sources:
                                row.text, row.sources = cleaned, sources
                report_background(health, "execution-orphan-sweep", True)
                if interrupted:
                    logger.info("execution_orphan_sweep interrupted=%s", len(interrupted))
            except (SQLAlchemyError, TimeoutError) as error:
                report_background(health, "execution-orphan-sweep", False)
                log_database_unavailable("sweep_expired", error)

    def confirm_lease(self, execution_id: int, body: BodyBatch, started: float) -> None:
        """只以已确认事务的发起时刻推算本地租约，排除借池、SQL 及提交耗时。"""
        if body.lost or body.status not in ACTIVE_CODES:
            return
        loop = asyncio.get_running_loop()
        if body.lease_deadline and loop.time() >= body.lease_deadline:
            self.lose_ownership(execution_id, body, "lease_confirmation_late")
            return
        deadline = started + LEASE_SECONDS - LEASE_MARGIN
        if deadline <= body.lease_deadline:
            return
        body.lease_deadline = deadline
        body.renew_after = started + RENEW_INTERVAL
        body.diagnostics.dispatch_deadline = body.lease_deadline
        if body.lease_timer is not None:
            body.lease_timer.cancel()
        body.lease_timer = loop.call_at(
            body.lease_deadline, self.lose_ownership, execution_id, body, "local_deadline",
        )

    def lose_ownership(self, execution_id: int, body: BodyBatch, reason: str) -> None:
        if body.lost or body.status not in ACTIVE_CODES:
            return
        body.lost = True
        body.closed = True
        body.diagnostics.dispatch_allowed.clear()
        logger.warning("execution_ownership_lost id=%s reason=%s", execution_id, reason)
        task = self.tasks.get(execution_id)
        if task is not None and task is not asyncio.current_task() and not task.cancelling():
            task.cancel()

    async def keep_leases(self, health: BackgroundHealth | None = None) -> None:
        """合批续租待续的队列和运行任务。闲置时不会借用数据库连接。"""
        loop = asyncio.get_running_loop()
        delay = RENEW_INTERVAL
        retry_delay = 1.0
        execution_ids = bindparam("execution_ids", type_=ARRAY(BigInteger()))
        while True:
            await asyncio.sleep(delay)
            delay = RENEW_INTERVAL
            started = loop.time()
            due = {
                execution_id: self.body_batches[execution_id]
                for execution_id in self.tasks
                if not self.body_batches[execution_id].lost
                and self.body_batches[execution_id].status in ACTIVE_CODES
                and self.body_batches[execution_id].renew_after <= started < self.body_batches[execution_id].lease_deadline
            }
            if not due:
                report_background(health, "execution-lease-renewal", True)
                retry_delay = 1.0
                continue
            try:
                async with short_transaction(self.sessions, "renew_leases") as session:
                    renewed = set((await session.exec(
                        update(Execution)
                        .where(col(Execution.id) == any_(execution_ids), self.active_status(), *self.owned_lease())
                        .values(lease_expires_at=self.renewed_expiry())
                        .returning(col(Execution.id)),
                        params={"execution_ids": list(due)},
                    )).scalars().all())
            except (SQLAlchemyError, TimeoutError) as error:
                report_background(health, "execution-lease-renewal", False)
                logger.warning("execution_lease_renew_failed count=%s type=%s", len(due), type(error).__name__)
                # 本地逐任务截止计时器独立于数据库重试，即使续租卡住也会停上游。
                delay = uniform(retry_delay / 2, retry_delay)
                retry_delay = min(5, retry_delay * 2)
                continue
            report_background(health, "execution-lease-renewal", True)
            retry_delay = 1.0
            for execution_id, body in due.items():
                if execution_id in renewed:
                    self.confirm_lease(execution_id, body, started)
                else:
                    # 终态提交同时会从续租结果消失。等本地终态发布后再判断。
                    async with body.changed:
                        self.lose_ownership(execution_id, body, "renew_rejected")

    async def finish_owned(
        self, execution_id: int, body: BodyBatch, status: ExecutionCode, reason: FinishReason,
        error: str | None = None,
    ) -> bool:
        """以调用方持有正文锁时的状态完成执行，原子释放数据库租约。"""
        if body.lost or body.status not in ACTIVE_CODES:
            return False
        graph = body.graph
        statement = (
            update(Execution)
            .where(*self.owned_execution(execution_id, body.status))
            .values(
                status=status,
                error=error,
                finish_reason=reason,
                attempts=body.diagnostics.snapshot(),
                input_tokens=graph.input_tokens,
                output_tokens=graph.output_tokens,
                usage_status=graph.usage_status,
                finished_at=func.now(),
                worker_id=None,
                lease_expires_at=None,
            )
        )
        async with short_transaction(self.sessions, "finish") as session:
            sources, aligned = graph.sources, graph.final_text
            if status == ExecutionCode.INTERRUPTED:
                # 停止入口已提交接收的正文和来源，生成器可能另有尚未接收的片段。
                sources, aligned = body.sources, None
            if status == ExecutionCode.FAILED and reason == FinishReason.EMPTY_BODY:
                # 越界编号剥离后若无剩余有效正文，按空正文失败收尾，避免推给前端空 COMPLETED 答复。
                sources = []
                aligned = ""
                statement = statement.values(is_body_committed=False)
            if aligned is not None:
                statement = statement.values(text=aligned)
            updated = await session.scalar(statement.values(sources=sources).returning(col(Execution.id)))
        if updated is None:
            self.lose_ownership(execution_id, body, "finish_rejected")
            return False
        body.status = status
        return True

    async def interrupt_owned(self, execution_id: int, body: BodyBatch, reason: FinishReason) -> None:
        """暂停新派发，依次提交末段和中断，再取消本实例的上游。"""
        async with body.changed:
            if body.lost or body.status not in ACTIVE_CODES:
                return
            body.diagnostics.dispatch_allowed.clear()
            try:
                if await self.flush_body(execution_id, body) and await self.finish_owned(
                    execution_id, body, ExecutionCode.INTERRUPTED, reason,
                    "WORKER_LOST" if reason == FinishReason.WORKER_LOST else None,
                ):
                    body.closed = True
                    body.changed.notify()
                    task = self.tasks.get(execution_id)
                    if task is not None and not task.cancelling():
                        task.cancel()
            except (SQLAlchemyError, TimeoutError, asyncio.CancelledError):
                # 中断结果可能已经提交，不能在结果未知时恢复派发。
                self.lose_ownership(execution_id, body, "stop_unconfirmed")
                raise
            finally:
                if not body.lost and body.status in ACTIVE_CODES:
                    body.diagnostics.dispatch_allowed.set()

    async def stop(self, execution_id: int) -> Snapshot:
        """停止本实例活动执行或收尾已过期记录，其他实例的活租约返回 503。"""
        async with control_budget("stop"):
            body = self.body_batches.get(execution_id)
            if body is not None:
                await self.interrupt_owned(execution_id, body, FinishReason.USER_STOPPED)
            async with short_transaction(self.sessions, "stop") as session:
                result = (await session.exec(select(Execution, self.lease_expired()).where(
                    col(Execution.id) == execution_id,
                ))).one_or_none()
                if result is None:
                    raise ExecutionRejected(404, "EXECUTION_NOT_FOUND", "Execution not found.")
                row, expired = result
                if row.status in ACTIVE_CODES and expired:
                    row = await self.settle_orphan(session, row)
                if row.status in ACTIVE_CODES:
                    raise ExecutionRejected(503, "DEPENDENCY_UNAVAILABLE", "Chat owner is unavailable for stop.")
                return self.snapshot(row)

    async def _append_body(
        self, execution_id: int, statement: Update, expected: int, appended: int,
    ) -> float | None:
        loop = asyncio.get_running_loop()
        for _ in range(2):
            started = loop.time()
            try:
                async with short_transaction(self.sessions, "flush_body", seconds=2.5) as session:
                    updated = await session.scalar(statement)
                return started if updated is not None else None
            except (SQLAlchemyError, TimeoutError) as error:
                logger.warning("execution_flush_unconfirmed id=%s type=%s", execution_id, type(error).__name__)
                # 锁行读回等前一笔事务提交或回滚。长度按数据库字符数计算，与 SSE 的 UTF-16 无关。
                async with short_transaction(self.sessions, "confirm_body") as session:
                    length = await session.scalar(
                        select(func.char_length(col(Execution.text)))
                        .where(*self.owned_execution(execution_id, ExecutionCode.RUNNING))
                        .with_for_update()
                    )
                if length == appended:
                    return started
                if length != expected:
                    break
        return None

    async def flush_body(self, execution_id: int, body: BodyBatch) -> bool:
        """在正文锁内追加一批字符，提交结果未知时先读回长度再决定是否重试。"""
        if body.lost or body.status not in ACTIVE_CODES:
            return False
        if not body.parts:
            return True
        text = "".join(body.parts)
        visible = CitationProtocol.has_visible_body(text)
        expected = body.persisted_length
        appended = expected + len(text)
        statement = (
            update(Execution)
            .where(
                *self.owned_execution(execution_id, ExecutionCode.RUNNING),
                func.char_length(col(Execution.text)) == expected,
            )
            .values(text=col(Execution.text) + text, sources=body.sources, lease_expires_at=self.renewed_expiry())
            .returning(col(Execution.id))
        )
        if visible and not body.committed:
            statement = statement.values(is_body_committed=True)
        loop = asyncio.get_running_loop()
        append_started = None
        started = loop.time()
        try:
            async with asyncio.timeout_at(min(body.lease_deadline, started + CONTROL_TIMEOUT)):
                append_started = await self._append_body(execution_id, statement, expected, appended)
        except (SQLAlchemyError, TimeoutError) as error:
            logger.warning("execution_flush_confirmation_failed id=%s type=%s", execution_id, type(error).__name__)
        if append_started is None:
            self.lose_ownership(execution_id, body, "flush_rejected_or_unconfirmed")
            return False
        self.confirm_lease(execution_id, body, append_started)
        body.persisted_length = appended
        body.parts.clear()
        body.size = 0
        body.deadline = loop.time() + BODY_FLUSH_INTERVAL
        body.committed = body.committed or visible
        timing = body.timing
        if timing is not None and timing.first_body_committed_ms is None and visible:
            timing.first_body_committed_ms = timing.elapsed_ms()
        return not body.lost

    async def flush_body_on_deadline(self, execution_id: int, body: BodyBatch) -> None:
        loop = asyncio.get_running_loop()
        async with body.changed:
            while not body.closed:
                if not body.parts:
                    await body.changed.wait()
                elif loop.time() >= body.deadline:
                    await self.flush_body(execution_id, body)
                else:
                    try:
                        # 等上游下一块时也要按时刷库，不能通过超时取消供应商读取。
                        async with asyncio.timeout_at(body.deadline):
                            await body.changed.wait()
                    except TimeoutError:
                        continue

    async def stream_body(
        self, execution_id: int, request: SubmitExecution, graph: ConfiguredChat,
        prompts: PromptSnapshot, body: BodyBatch,
    ) -> None:
        stream_error: Exception | None = None
        loop = asyncio.get_running_loop()
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(self.flush_body_on_deadline(execution_id, body))
            try:
                async with aclosing(
                    graph.stream(
                        {
                            "execution_id": execution_id,
                            "request_id": request.request_id,
                            "question": request.question,
                            "quote": request.quote,
                            "source": request.source,
                            "history": request.history,
                            "persona": prompts.persona,
                            "scope_policy": prompts.scope_policy,
                            "tool_routing": prompts.tool_routing,
                        },
                        on_progress=body.record_progress,
                        timing=body.timing,
                    )
                ) as chunks:
                    async for text in chunks:
                        if not text:
                            continue
                        async with body.changed:
                            if body.closed:
                                break
                            # 固定当前已接收片段的来源，避免停止时带上尚未接收的下一个脚注。
                            body.sources = graph.sources.copy()
                            body.parts.append(text)
                            body.size += len(text.encode())
                            if loop.time() >= body.deadline or body.size >= BODY_FLUSH_BYTES:
                                if not await self.flush_body(execution_id, body):
                                    break
                            else:
                                body.changed.notify()
            except Exception as error:  # noqa: BLE001 - 退出任务组后由 run 统一处理
                # 保留上游错误类型，刷完尾段再交给执行错误处理。
                stream_error = error
            finally:
                await self._close_stream_body(execution_id, body)
        if stream_error is not None:
            raise stream_error

    async def _close_stream_body(self, execution_id: int, body: BodyBatch) -> None:
        async with body.changed:
            body.closed = True
            body.changed.notify()
            # 停止入口负责提交尾段，失权或强制取消时保留最后一次已确认快照。
            task = asyncio.current_task()
            if task is not None and not task.cancelling():
                await self.flush_body(execution_id, body)

    async def _start_owned(self, execution_id: int, body: BodyBatch) -> bool:
        """持锁确认租约与受理状态，数据库推进成功后才允许消费模型流。"""
        async with body.changed:
            if body.lost or body.status != ExecutionCode.ACCEPTED:
                return False
            async with short_transaction(self.sessions, "start") as session:
                started = await session.scalar(
                    update(Execution)
                    .where(*self.owned_execution(execution_id, ExecutionCode.ACCEPTED))
                    .values(status=ExecutionCode.RUNNING)
                    .returning(col(Execution.id))
                )
            if started is None:
                self.lose_ownership(execution_id, body, "start_rejected")
                return False
            body.status = ExecutionCode.RUNNING
            return True

    async def run(
        self,
        execution_id: int,
        request: SubmitExecution,
        prompts: PromptSnapshot,
        body: BodyBatch,
    ) -> None:
        timing = body.timing
        try:
            # 1. 获得执行槽后才从已受理切换到运行中。
            async with self.workers:
                if timing is not None:
                    timing.slot_acquired_ms = timing.elapsed_ms()
                if not await self._start_owned(execution_id, body):
                    return
                if timing is not None:
                    timing.running_committed_ms = timing.elapsed_ms()
                # 2. 首块立即保存，后续合批；订阅者只读取已提交的正文。
                body.diagnostics.stream_deadline = asyncio.get_running_loop().time() + self.stream_total_seconds
                await self.stream_body(execution_id, request, body.graph, prompts, body)
                # 3. 全部正文保存后，原子提交完成状态与对齐后的引用；清洗后为空正文则按 EMPTY_BODY 失败。
                async with body.changed:
                    effective_empty = body.graph.final_text is not None and not body.graph.final_text.strip()
                    if body.committed and not effective_empty:
                        await self.finish_owned(execution_id, body, ExecutionCode.COMPLETED, FinishReason.COMPLETED)
                    else:
                        await self.finish_owned(
                            execution_id, body, ExecutionCode.FAILED, FinishReason.EMPTY_BODY, "MODEL_UNAVAILABLE",
                        )
        except SQLAlchemyError as error:
            log_database_unavailable("run", error)
            self.lose_ownership(execution_id, body, "transition_unconfirmed")
        except Exception as error:  # noqa: BLE001 - 任务边界统一脱敏
            self._log_failure(execution_id, error)
            reason, error_code = self.failure_result(error, body)
            try:
                async with body.changed:
                    await self.finish_owned(execution_id, body, ExecutionCode.FAILED, reason, error_code)
            except (SQLAlchemyError, TimeoutError) as finish_error:
                log_database_unavailable("finish_failure", finish_error)
                self.lose_ownership(execution_id, body, "failure_unconfirmed")

    @staticmethod
    def failure_result(error: Exception, body: BodyBatch) -> tuple[FinishReason, str]:
        if isinstance(error, StreamDeadlineExceeded):
            body.diagnostics.interrupt_stream()
            # 列约束要求原因 4 有已提交正文；空正文用已支持的 0，协议错误码仍是流中断。
            reason = FinishReason.STREAM_INTERRUPTED if body.committed else FinishReason.UNSPECIFIED
            return reason, error.code
        reason = body.diagnostics.finish_reason
        if isinstance(error, ExecutionRejected):
            if error.code == "MODEL_STREAM_INTERRUPTED":
                return stream_failure_reason(body.committed, reason), error.code
            return reason or FinishReason.INTERNAL_ERROR, error.code
        if isinstance(error, UpstreamStreamError):
            return reason or FinishReason.UNAVAILABLE, "EXECUTION_FAILED"
        return FinishReason.INTERNAL_ERROR, "EXECUTION_FAILED"

    @staticmethod
    def _log_failure(execution_id: int, error: Exception) -> None:
        # 只记录异常类型链，区分 DNS 超时和传输失败，避免输出密钥、请求体或供应商响应。
        cause = error.__cause__
        causes: list[str] = []
        while cause is not None and len(causes) < 4:
            causes.append(type(cause).__name__)
            cause = cause.__cause__
        logger.warning(
            "execution failed id=%s type=%s causes=%s",
            execution_id,
            type(error).__name__,
            " -> ".join(causes) or "-",
        )

    def _initial_progress(self, initial: Snapshot, execution_id: int) -> tuple[BodyBatch | None, Progress | None, int]:
        """已发正文的订阅不补发阶段；空正文从快照所含阶段之后追赶。"""
        if initial.text:
            return None, None, 0
        body = self.body_batches.get(execution_id)
        progress = initial.public_progress
        sent = 0
        if body is not None and progress is not None and progress in body.progress:
            sent = body.progress.index(progress) + 1
        return body, progress, sent

    async def events(
        self, initial: Snapshot
    ) -> AsyncIterator[
        tuple[Literal["snapshot", "progress", "sources", "delta", "terminal"], Snapshot | Progress | Sources | Delta]
    ]:
        execution_id = int(initial.execution_id)
        body, progress, sent = self._initial_progress(initial, execution_id)
        yield "snapshot", initial
        if progress is not None:
            yield "progress", progress
        # 复用订阅轮询。保留本次执行的阶段记录，短检索也会在首段正文前发出。
        previous = initial.text
        previous_sources = initial.sources
        snapshot = initial
        while snapshot.status in ACTIVE:
            polled = await self._poll_snapshot(execution_id)
            if polled is None:
                return
            snapshot = polled
            for stage in body.progress[sent:] if body is not None else ():
                sent += 1
                yield "progress", stage
            if snapshot.status not in ACTIVE and (
                snapshot.sources[:len(previous_sources)] != previous_sources or not snapshot.text.startswith(previous)
            ):
                # 历史记录清理可能改写已发正文或移除来源，此时用终态快照整体替换。
                break
            if snapshot.sources != previous_sources:
                yield "sources", Sources(sources=snapshot.sources)
                previous_sources = snapshot.sources
            # 偏移按 UTF-16 计数，表情等字符也能与 Java 和浏览器的字符串索引对齐。
            if snapshot.text != previous:
                delta = Delta(
                    offset=len(previous.encode("utf-16-le")) // 2,
                    text=snapshot.text[len(previous) :],
                )
                yield "delta", delta
                previous = snapshot.text
        yield "terminal", snapshot

    async def _poll_snapshot(self, execution_id: int) -> Snapshot | None:
        """每次成功读取后重置预算，仅对 503 退避；失败时结束订阅，不伪造终态。"""
        loop = asyncio.get_running_loop()
        retry_deadline: float | None = None
        delay = 0.25
        while True:
            await asyncio.sleep(delay)
            deadline = retry_deadline if retry_deadline is not None else loop.time() + SSE_FAILURE_BUDGET
            try:
                async with asyncio.timeout_at(deadline):
                    return await self.get(execution_id)
            except ExecutionRejected as error:
                if error.status != 503:
                    return None
                retry_deadline = deadline
                remaining = deadline - loop.time()
                if remaining <= 0:
                    logger.warning("execution_sse_poll_budget_expired id=%s", execution_id)
                    return None
                delay = min(delay * 2, 1.25, remaining)
                continue
            except TimeoutError:
                logger.warning("execution_sse_poll_budget_expired id=%s", execution_id)
                return None
