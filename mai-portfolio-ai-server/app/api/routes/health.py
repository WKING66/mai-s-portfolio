from fastapi import APIRouter, Request

from app.api.dependencies import DatabaseSessions
from app.service.health import check_readiness

router = APIRouter(prefix="/health")


@router.get("/live")
async def live() -> dict[str, str]:
    return {"status": "live"}


@router.get("/ready")
async def ready(sessions: DatabaseSessions, request: Request) -> dict[str, str]:
    await check_readiness(sessions, production=request.app.state.settings.ai_environment == "prod")
    request.app.state.background_health.require_ready()
    return {"status": "ready"}
