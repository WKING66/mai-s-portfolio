import { hasDedicatedPolicy } from '../shared/utils/publicPageCache'
import { fallbackPageHeaders } from './utils/pageHeaders'

// 复用 Nitro 对敏感错误的脱敏、状态码和安全头，只改变页面缓存策略。
export default defineNitroErrorHandler(async (error, event, { defaultHandler }) => {
  if (hasDedicatedPolicy(event.path.split('?')[0]!)) {
    return
  }
  const response = await defaultHandler(error, event, { json: true })
  setResponseStatus(event, response.status, response.statusText)
  setResponseHeaders(event, response.headers)
  fallbackPageHeaders(event)
  return send(event, JSON.stringify(response.body, null, 2))
})
