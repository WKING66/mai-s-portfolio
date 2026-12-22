import { createHash } from 'node:crypto'
import { hasDedicatedPolicy, isPublicPageRequest } from '../../shared/utils/publicPageCache'

import type { IncomingMessage, ServerResponse } from 'node:http'

interface PageEvent {
  node: { req: IncomingMessage; res: ServerResponse }
  path: string
  context: {
    [key: string]: unknown
    maiPublicPageComplete?: boolean
    maiCachePolicyApplied?: boolean
  }
}

interface RenderedPage {
  headers?: Record<string, unknown>
  statusCode?: number
  body?: unknown
}

function canShare({ node: { req, res }, context }: PageEvent, response: RenderedPage) {
  const hasCookie =
    res.hasHeader('set-cookie') ||
    Object.keys(response.headers ?? {}).some((key) => key.toLowerCase() === 'set-cookie')
  return (
    !hasCookie &&
    context.maiPublicPageComplete === true &&
    (response.statusCode ?? res.statusCode) === 200 &&
    isPublicPageRequest(req.method, req.url ?? '', req.headers)
  )
}

export function applyPageHeaders(event: PageEvent, response: RenderedPage) {
  const { res } = event.node
  if (hasDedicatedPolicy(event.path.split('?')[0]!)) {
    return
  }
  event.context.maiCachePolicyApplied = true

  // 同时检查渲染结果和已写入 Node 的头，避免覆盖会话响应的隔离策略。
  const headers = (response.headers ??= {})
  const eligible = canShare(event, response)
  for (const key of Object.keys(headers)) {
    if (['etag', 'cache-control', 'x-accel-expires'].includes(key.toLowerCase())) {
      Reflect.deleteProperty(headers, key)
    }
  }
  if (eligible && typeof response.body === 'string' && response.body.length > 0) {
    // 哈希包含构建资源路径。压缩由网关完成，各编码共享弱校验值。
    const digest = createHash('sha256').update(response.body).digest('base64url').slice(0, 32)
    headers.etag = 'W/"' + digest + '"'
    headers['cache-control'] = 'public, no-cache'
    headers['x-accel-expires'] = '480'
  } else {
    res.removeHeader('etag')
    headers['cache-control'] = 'private, no-store'
    headers['x-accel-expires'] = '0'
  }
}

// JSON 错误可能跳过 Vue 渲染，保留资源和专用端点自身的策略。
export function fallbackPageHeaders(event: PageEvent) {
  if (event.context.maiCachePolicyApplied || hasDedicatedPolicy(event.path.split('?')[0]!)) {
    return
  }
  const { res } = event.node
  res.setHeader('cache-control', 'private, no-store')
  res.setHeader('x-accel-expires', '0')
  res.removeHeader('etag')
}
