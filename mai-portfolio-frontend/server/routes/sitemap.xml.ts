import { createSitemapXml, getSafeSiteOrigin, SEO_SITE_URL_UNCONFIGURED } from '#shared/utils/seo'
import { fetchAllPublicBlogs } from '../utils/publicContent'

const SITEMAP_UPSTREAM_UNAVAILABLE = 'Sitemap upstream is temporarily unavailable\n'

export default defineEventHandler(async (event) => {
  // 1. 复用统一域名校验与 Fail-Closed 策略；未配置或非法域名时直接返回 503。
  const config = useRuntimeConfig(event)
  const siteOrigin = getSafeSiteOrigin(config.public.siteUrl)
  if (!siteOrigin) {
    setResponseStatus(event, 503)
    setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return SEO_SITE_URL_UNCONFIGURED + '\n'
  }

  // 2. 匿名翻页读取全部 PUBLIC 文章；上游失败、分页异常或视图不符时返回可重试 503，拒绝吐残缺地图。
  try {
    const articles = await fetchAllPublicBlogs(config.backendUrl)
    const blogSlugs = articles
      .map((article) => article.slug)
      .filter((slug): slug is string => typeof slug === 'string')
    const sitemapXml = createSitemapXml(siteOrigin, {
      includeBlogList: blogSlugs.length > 0,
      blogSlugs,
    })
    if (sitemapXml === null) {
      setResponseStatus(event, 503)
      setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
      return SEO_SITE_URL_UNCONFIGURED + '\n'
    }
    setHeader(event, 'Content-Type', 'application/xml; charset=utf-8')
    return sitemapXml
  } catch {
    setResponseStatus(event, 503)
    setHeader(event, 'Retry-After', 60)
    setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return SITEMAP_UPSTREAM_UNAVAILABLE
  }
})
