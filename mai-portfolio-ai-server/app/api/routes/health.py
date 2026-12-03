from fastapi import APIRouter

from app.api.dependencies import DatabaseSessions
from app.service.health import check_readiness

router = APIRouter(prefix="/health")


@router.get("/live")
async def live() -> dict[str, str]:
    return {"status": "live"}


@router.get("/ready")
async def ready(sessions: DatabaseSessions) -> dict[str, str]:
    await check_readiness(sessions)
    return {"status": "ready"}
