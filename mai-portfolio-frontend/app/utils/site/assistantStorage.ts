/** 浏览器保留匿名编号与待确认认领身份，正式问答从服务端读取。 */
export const ANONYMOUS_CONVERSATION_KEY = 'portfolio-agent:visitor'
const ANONYMOUS_CLAIM_KEY = 'portfolio-agent:visitor-claim-account'

export function restoreAnonymousClaimAccount(): string | undefined {
  try {
    return localStorage.getItem(ANONYMOUS_CLAIM_KEY) ?? undefined
  } catch {
    return undefined
  }
}

export function rememberAnonymousClaimAccount(account?: string) {
  try {
    if (account) {
      localStorage.setItem(ANONYMOUS_CLAIM_KEY, account)
    } else {
      localStorage.removeItem(ANONYMOUS_CLAIM_KEY)
    }
  } catch {
    // 当前应用仍在内存中保留认领身份，直到服务器确认结果。
  }
}

export function restoreAnonymousConversation(storage?: Storage): string | undefined {
  try {
    const browserStorage = storage ?? localStorage
    // 清理旧版账号问答缓存，账号历史统一从服务端读取。
    clearAccountKeys(browserStorage)
    const saved = browserStorage.getItem(ANONYMOUS_CONVERSATION_KEY)
    if (!saved) {
      return
    }
    const id = readStoredId(saved)
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(id)) {
      browserStorage.removeItem(ANONYMOUS_CONVERSATION_KEY)
      return
    }
    // 覆盖旧对象，移除 pending、turns 等曾缓存的正文。
    browserStorage.setItem(ANONYMOUS_CONVERSATION_KEY, id)
    return id
  } catch {
    // 存储不可用时，当前页面仍通过内存状态参与服务端会话。
    return
  }
}

function clearAccountKeys(browserStorage: Storage) {
  const oldKeys = Array.from({ length: browserStorage.length }, (_, index) =>
    browserStorage.key(index),
  )
  for (const key of oldKeys) {
    if (key?.startsWith('portfolio-agent:account:')) {
      browserStorage.removeItem(key)
    }
  }
}

function readStoredId(saved: string): unknown {
  if (!saved.startsWith('{')) {
    return saved
  }
  try {
    const legacy: unknown = JSON.parse(saved)
    return typeof legacy === 'object' && legacy !== null && 'id' in legacy ? legacy.id : null
  } catch {
    return null
  }
}

export function rememberAnonymousConversation(id?: string, storage?: Storage) {
  try {
    const browserStorage = storage ?? localStorage
    if (id) {
      browserStorage.setItem(ANONYMOUS_CONVERSATION_KEY, id)
    } else {
      browserStorage.removeItem(ANONYMOUS_CONVERSATION_KEY)
    }
  } catch {
    // 浏览器限制本地存储不影响已完成的服务端操作。
  }
}
