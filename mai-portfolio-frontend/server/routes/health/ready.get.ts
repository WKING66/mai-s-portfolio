import { checkBackendReadiness } from '../../utils/healthReady'

export default defineEventHandler(async (event) => {
  // 就绪探针使用部署配置的后端地址并在短超时内核验 /api/v1/profile 有效载荷；不泄露后端地址与堆栈。
  const { backendUrl } = useRuntimeConfig(event)
  const result = await checkBackendReadiness(backendUrl)
  setResponseStatus(event, result.statusCode)
  setHeader(event, 'Cache-Control', 'no-store')
  return result.body
})
