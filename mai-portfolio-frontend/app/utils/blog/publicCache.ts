import { clearNuxtData, useNuxtApp } from '#app'
import { BLOG_PUBLIC_CACHE_PREFIX } from '../../constants/blogs'

/** 判断 Nuxt 缓存键是否属于公开博客列表或公开文章详情投影。 */
export function isBlogPublicCacheKey(key: string): boolean {
  return key.startsWith(BLOG_PUBLIC_CACHE_PREFIX)
}

/**
 * 清理当前 Nuxt 应用中的公开博客缓存（列表与文章详情）。
 * 博客内容/属性修改以及知识后台行内可见等级调整共用同一入口，避免公开页展示过期内容。
 */
export function invalidateBlogPublicCache(
  nuxtApp: Pick<ReturnType<typeof useNuxtApp>, 'runWithContext'> = useNuxtApp(),
): void {
  nuxtApp.runWithContext(() => clearNuxtData(isBlogPublicCacheKey))
}
