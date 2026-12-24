export default defineEventHandler((event) => {
  // 存活探针仅证明 Nitro 进程响应，不访问后端或外部依赖。
  setResponseStatus(event, 200)
  setHeader(event, 'Cache-Control', 'no-store')
  return { status: 'ok' }
})
