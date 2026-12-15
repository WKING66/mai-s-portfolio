import { useHead, useRuntimeConfig, useSeoMeta } from '#app'
import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import {
  getCanonicalUrl,
  getSafeSiteOrigin,
  SEO_INDEX,
  SEO_NOINDEX,
  SEO_SITE_NAME,
} from '#shared/utils/seo'

interface PortfolioSeoOptions {
  title: MaybeRefOrGetter<string>
  description: MaybeRefOrGetter<string>
  canonicalPath: MaybeRefOrGetter<string | undefined>
  available: MaybeRefOrGetter<boolean>
  robots?: MaybeRefOrGetter<string | undefined>
  ogType?: 'website' | 'article'
  twitterCard?: 'summary' | 'summary_large_image'
  image?: MaybeRefOrGetter<string | undefined>
}

function normalizeShareImageUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
    return undefined
  }
  return trimmed
}

/**
 * 公开页面共享元数据策略：统一从部署配置生成规范地址与分享元数据。
 * 分享卡片保持简洁实用（仅输出标题、规范链接与简介；文章无公开封面时不硬凑默认图）。
 */
export function usePortfolioSeo(options: PortfolioSeoOptions) {
  // 1. 从部署配置建立规范地址，不以当前请求 Host 推断公开域名；非法配置 Fail-Closed。
  const siteOrigin = getSafeSiteOrigin(useRuntimeConfig().public.siteUrl)
  const canonicalUrl = computed(() => {
    const path = toValue(options.canonicalPath)
    return path ? getCanonicalUrl(siteOrigin, path) : undefined
  })
  const shareImageUrl = computed(() => normalizeShareImageUrl(toValue(options.image)))
  const robotsValue = computed(() => {
    if (!siteOrigin) {
      return SEO_NOINDEX
    }
    const explicitRobots = toValue(options.robots)
    if (explicitRobots) {
      return explicitRobots
    }
    return toValue(options.available) ? SEO_INDEX : SEO_NOINDEX
  })

  // 2. 元数据随页面内容更新；缺少域名或公开内容时禁止索引。
  useSeoMeta({
    title: () => toValue(options.title),
    description: () => toValue(options.description) || undefined,
    robots: () => robotsValue.value,
    ogTitle: () => toValue(options.title),
    ogDescription: () => toValue(options.description) || undefined,
    ogUrl: () => canonicalUrl.value,
    ogType: options.ogType ?? 'website',
    ogSiteName: SEO_SITE_NAME,
    ogLocale: 'zh_CN',
    ogImage: () => shareImageUrl.value,
    twitterCard: options.twitterCard ?? 'summary',
    twitterTitle: () => toValue(options.title),
    twitterDescription: () => toValue(options.description) || undefined,
    twitterImage: () => shareImageUrl.value,
  })
  useHead(() => ({
    link: canonicalUrl.value ? [{ rel: 'canonical', href: canonicalUrl.value }] : [],
  }))
  return { siteOrigin }
}
