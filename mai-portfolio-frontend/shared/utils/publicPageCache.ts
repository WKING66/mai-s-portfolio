const article = /^\/blog\/(?!.*--)[a-z0-9](?:[a-z0-9-]{0,158}[a-z0-9])?$/
const themes = ['', 'portfolio-theme=light', 'portfolio-theme=dark']

// 直接使用原始 URL，避免解码、去尾斜杠或丢弃空查询串扩大白名单。
export function isPublicPageRequest(
  method: string | undefined,
  url: string,
  headers: Record<string, string | string[] | undefined>,
) {
  if (
    method !== 'GET' ||
    headers.authorization !== undefined ||
    headers['x-nuxt-error'] !== undefined
  ) {
    return false
  }
  return isCanonical(url) && anonymous(headers)
}

function anonymous(headers: Record<string, string | string[] | undefined>) {
  return (
    headers['x-mai-page-bypass'] !== '1' && themes.includes(String(headers.cookie ?? '').trim())
  )
}

function isCanonical(url: string) {
  return ['/', '/blog', '/projects'].includes(url) || article.test(url)
}

export function hasDedicatedPolicy(path: string) {
  return (
    /^\/(?:_nuxt|api|health)\//.test(path) ||
    ['/favicon.ico', '/robots.txt', '/sitemap.xml', '/llms.txt'].includes(path)
  )
}
