import { createLlmsText, getSafeSiteOrigin, SEO_SITE_URL_UNCONFIGURED } from '#shared/utils/seo'
import {
  fetchAllPublicBlogs,
  fetchPublicFeaturedProjects,
  fetchPublicProfile,
} from '../utils/publicContent'

const LLMS_UPSTREAM_UNAVAILABLE = 'llms.txt upstream is temporarily unavailable\n'

export default defineEventHandler(async (event) => {
  // 1. 公开域名由部署配置提供，未配置或非法时 Fail-Closed 返回 503。
  const config = useRuntimeConfig(event)
  const siteOrigin = getSafeSiteOrigin(config.public.siteUrl)
  if (!siteOrigin) {
    setResponseStatus(event, 503)
    setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return SEO_SITE_URL_UNCONFIGURED + '\n'
  }

  // 2. 按需匿名拉取公开资料、代表项目与全部 PUBLIC 文章，不与 ai_index_enabled 耦合。
  try {
    const [profile, projects, articles] = await Promise.all([
      fetchPublicProfile(config.backendUrl),
      fetchPublicFeaturedProjects(config.backendUrl),
      fetchAllPublicBlogs(config.backendUrl),
    ])
    const text = createLlmsText(siteOrigin, { profile, projects, articles })
    if (text === null) {
      setResponseStatus(event, 503)
      setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
      return SEO_SITE_URL_UNCONFIGURED + '\n'
    }
    setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return text
  } catch {
    setResponseStatus(event, 503)
    setHeader(event, 'Retry-After', 60)
    setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return LLMS_UPSTREAM_UNAVAILABLE
  }
})
