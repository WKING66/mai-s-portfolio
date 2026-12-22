import type { ApiResponse } from '../../api/types'

type Result<T> = ApiResponse<T> | null | undefined

// HTTP 成功也可能只有业务错误信封，逐个核对当前页面实际消费的投影。
export function validProfile(response: Result<unknown>, error: unknown) {
  return !error && response?.code === 'OK' && Boolean(response.data)
}

export function validList(response: Result<{ view: string; items: unknown[] }>, error: unknown) {
  return (
    !error &&
    response?.code === 'OK' &&
    response.data?.view === 'PUBLIC' &&
    Array.isArray(response.data.items)
  )
}

export function validArticle(
  response: Result<{ status: string; stage: string; slug: string | null }>,
  error: unknown,
  slug: string,
) {
  return (
    !error &&
    response?.code === 'OK' &&
    response.data?.status === 'PUBLISHED' &&
    response.data.stage === 'PUBLISHED' &&
    response.data.slug === slug
  )
}

export function markPublicPage(...checks: boolean[]) {
  const event = useRequestEvent()
  if (event && checks.length && checks.every(Boolean)) {
    event.context.maiPublicPageComplete = true
  }
}
