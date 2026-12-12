import type { SessionResponse } from '../../api/session'
import type { AccountProfileVo } from '../../api/account'
import { assetUrlsFresh } from '../assets/urls'

export const ACCOUNT_SNAPSHOT_KEY = 'portfolio:account:v1'
interface AccountSnapshot {
  session: SessionResponse
  profile: AccountProfileVo | null
}
interface SnapshotState extends AccountSnapshot {
  ready: boolean
}
type SnapshotStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const isNullableString = (storedSnapshot: unknown): storedSnapshot is string | null =>
  storedSnapshot === null || typeof storedSnapshot === 'string'

function isRoleList(roles: unknown): roles is string[] {
  return Array.isArray(roles) && roles.every((role) => typeof role === 'string')
}

function isSession(
  value: Record<string, unknown> | null,
): value is Record<string, unknown> & SessionResponse {
  return (
    typeof value?.loggedIn === 'boolean' &&
    isRoleList(value.roles) &&
    isNullableString(value.username) &&
    isNullableString(value.csrfToken)
  )
}

function restoreSession(value: Record<string, unknown> | null): SessionResponse | null {
  if (!isSession(value)) {
    return null
  }
  const { loggedIn, username, csrfToken, roles } = value
  if (!loggedIn) {
    return { loggedIn: false, username: null, csrfToken: null, roles: [] }
  }
  return username && csrfToken ? { loggedIn, username, csrfToken, roles } : null
}

function hasFreshAvatar(profile: Record<string, unknown>): boolean {
  return (profile.avatarUrl === null || profile.avatarExpiresAt !== null) && assetUrlsFresh(profile)
}

function restoreProfile(
  profile: Record<string, unknown> | null,
  username: string | null,
): AccountProfileVo | null {
  if (profile?.username !== username || username === null) {
    return null
  }
  const { nickname, avatarUrl, avatarExpiresAt } = profile
  if (
    !isNullableString(nickname) ||
    !isNullableString(avatarUrl) ||
    !isNullableString(avatarExpiresAt)
  ) {
    return null
  }
  return hasFreshAvatar(profile) ? { username, nickname, avatarUrl, avatarExpiresAt } : null
}

/** 浏览器快照只恢复展示状态，不能替代服务端 Cookie、账号状态或角色校验。 */
export function readAccountSnapshot(storage: SnapshotStorage): AccountSnapshot | null {
  try {
    // 1. 读取展示快照，再核对版本、会话字段和账号标识。
    const snapshotJson = storage.getItem(ACCOUNT_SNAPSHOT_KEY)
    if (!snapshotJson) {
      return null
    }
    const storedSnapshot = JSON.parse(snapshotJson)
    const session = storedSnapshot?.version === 1 && restoreSession(storedSnapshot.session)
    if (!session) {
      storage.removeItem(ACCOUNT_SNAPSHOT_KEY)
      return null
    }
    return {
      session,
      profile: session.loggedIn ? restoreProfile(storedSnapshot.profile, session.username) : null,
    }
  } catch {
    // 禁用存储、损坏 JSON 或配额不足都只能影响缓存，不影响正常登录和 API 查询。
    try {
      storage.removeItem(ACCOUNT_SNAPSHOT_KEY)
    } catch {
      /* 存储不可用。 */
    }
    return null
  }
}

/** 明确挑选字段，不持久化 pending/error、管理实体、密码或 HttpOnly 登录 Cookie。 */
export function persistAccountSnapshot(
  storage: SnapshotStorage,
  snapshotState: SnapshotState,
): void {
  // 1. 未确认的 SSR 状态不能覆盖浏览器已有快照。
  if (!snapshotState.ready) {
    return
  } // SSR 的未知状态不能覆盖浏览器已保存的快照。
  try {
    // 2. 只序列化可恢复的会话和资料字段，不保存操作状态或管理实体。
    const { loggedIn, username, csrfToken, roles } = snapshotState.session
    const snapshotProfile =
      loggedIn && snapshotState.profile?.username === username
        ? {
            username: snapshotState.profile.username,
            nickname: snapshotState.profile.nickname,
            avatarUrl: snapshotState.profile.avatarUrl,
            avatarExpiresAt: snapshotState.profile.avatarExpiresAt,
          }
        : null
    const snapshotJson = JSON.stringify({
      version: 1,
      session: { loggedIn, username, csrfToken, roles },
      profile: snapshotProfile,
    })
    // 3. 内容未变化时不写存储；存储故障不影响当前页面状态。
    if (storage.getItem(ACCOUNT_SNAPSHOT_KEY) !== snapshotJson) {
      storage.setItem(ACCOUNT_SNAPSHOT_KEY, snapshotJson)
    }
  } catch {
    /* 当前页面仍使用 Pinia；下一次刷新按无缓存恢复。 */
  }
}
