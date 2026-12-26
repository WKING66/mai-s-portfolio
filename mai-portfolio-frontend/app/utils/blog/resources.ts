import type { InjectionKey } from 'vue'
import type { DocumentResource } from '../../api/blogs'
import { getSafeSiteOrigin } from '../../../shared/utils/seo'

export const PREVIEW_TARGET: InjectionKey<(uri: string, image: boolean) => string | undefined> =
  Symbol('preview-target')

/** 站点 origin 解析（4A 策略）：优先使用配置域名，未配置时回退至当前请求/页面 origin，并经严格 HTTP(S) 归一化。 */
export function resolveSiteOrigin(configured?: string | null, fallback?: string | null): string {
  return getSafeSiteOrigin(configured ?? '') || getSafeSiteOrigin(fallback ?? '')
}

/** 邮件链接只允许单一收件人，不能通过参数预填正文或额外收件人。 */
export function isMailLink(uri: string) {
  return /^mailto:[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(uri)
}

function validLocalAnchor(raw: string, decoded: string) {
  if (!/^(?:#|\/[^#]*#)/.test(raw)) {
    return true
  }
  return /^[\p{L}\p{N}_-]+$/u.test(decoded.slice(decoded.indexOf('#') + 1))
}

function decodeTarget(raw: string) {
  try {
    return decodeURIComponent(raw)
  } catch {
    // 格式错误的编码不能作为标题片段，其他目标保留原始拼写供 URL 解析。
    return raw
  }
}

function hasUnsafeControlChar(rawUrl: string): boolean {
  return Array.from(rawUrl).some((character) => {
    const code = character.charCodeAt(0)
    return character === '\\' || code <= 0x1f || code === 0x7f
  })
}

/** API 投影同样是不可信输入；只允许 Web 地址及站内地址，拒绝脚本、data 与协议相对地址。 */
export function safeBlogUrl(rawUrl: string | null | undefined, image = false): string | undefined {
  if (!rawUrl || hasUnsafeControlChar(rawUrl)) {
    return
  }
  let decodedUrl = decodeTarget(rawUrl)
  if (!validLocalAnchor(rawUrl, decodedUrl)) {
    return
  }
  decodedUrl = decodedUrl.trim()
  if (/^(?:https?:\/\/|\/(?!\/)|#)/i.test(decodedUrl) || (!image && isMailLink(rawUrl))) {
    return rawUrl
  }
}

/** 仅解析本次文档版本已经授权的资源，不以任意 asset ID 调接口取地址。 */
export function resolveBlogResource(
  uri: string | undefined,
  resources: DocumentResource[],
  image = false,
): string | undefined {
  if (!uri) {
    return
  }
  if (!uri.startsWith('resource://')) {
    return safeBlogUrl(uri, image)
  }
  const resource = resources.find((item) => item.key === uri.slice(11))
  if (!resource || resource.status !== 'READY' || (image && resource.type !== 'IMAGE')) {
    return
  }
  return safeBlogUrl(resource.resourceUrl, image)
}

const RELATIVE_BASE = 'https://local.invalid'
const PUBLIC_MEDIA = /^\/api\/v1\/media\/public\/[1-9]\d*\/[a-f0-9]{32}$/
const RESTRICTED_SITE_PATH = /^\/(?:api|admin)(?:\/|$)/i
const ENCODED_PATH_SEPARATOR = /%(?:2f|5c)/i
const TRAVERSAL_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/
const MAX_PATH_DECODE_ROUNDS = 3

export interface ClassifyTargetOptions {
  /** 是否来自显式配置的受信任公开域名（如 NUXT_PUBLIC_SITE_URL）；回退或缺失时对受限路径保守拦截。 */
  trustedOrigin?: boolean
}

function decodePathOnce(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
  }
}

function collectDecodedPaths(pathname: string): string[] {
  const variants = [pathname]
  let current = pathname
  for (let round = 0; round < MAX_PATH_DECODE_ROUNDS; round++) {
    const next = decodePathOnce(current)
    if (next === current) {
      break
    }
    variants.push(next)
    current = next
  }
  return variants
}

function extractRawPathname(raw: string): string {
  if (raw.startsWith('/')) {
    return raw.split(/[?#]/, 1)[0] ?? '/'
  }
  const schemeEnd = raw.indexOf('://')
  if (schemeEnd < 0) {
    return '/'
  }
  const pathStart = raw.indexOf('/', schemeEnd + 3)
  if (pathStart < 0) {
    return '/'
  }
  return raw.slice(pathStart).split(/[?#]/, 1)[0] ?? '/'
}

function normalizeRoutePath(candidate: string): string | undefined {
  const normalized = candidate.replaceAll('\\', '/')
  if (normalized.startsWith('//')) {
    return undefined
  }
  const url = parseSafeUrl(normalized, RELATIVE_BASE)
  return url && url.origin === RELATIVE_BASE ? url.pathname : undefined
}

function isRestrictedNormalizedPath(pathname: string): boolean {
  return collectDecodedPaths(pathname).some((candidate) => {
    if (RESTRICTED_SITE_PATH.test(candidate)) {
      return true
    }
    const normalized = normalizeRoutePath(candidate)
    return !normalized || RESTRICTED_SITE_PATH.test(normalized)
  })
}

function isUnsafeSitePath(pathname: string): boolean {
  return collectDecodedPaths(pathname).some((candidate) => {
    if (
      ENCODED_PATH_SEPARATOR.test(candidate) ||
      hasUnsafeControlChar(candidate) ||
      TRAVERSAL_SEGMENT.test(candidate) ||
      RESTRICTED_SITE_PATH.test(candidate)
    ) {
      return true
    }
    const normalized = normalizeRoutePath(candidate)
    return !normalized || RESTRICTED_SITE_PATH.test(normalized)
  })
}

function hasUnsafeSiteRoute(raw: string, pathname: string): boolean {
  return isUnsafeSitePath(extractRawPathname(raw)) || isUnsafeSitePath(pathname)
}

function hasSafeHttpOrigin(url: URL): boolean {
  const http = url.protocol === 'http:' || url.protocol === 'https:'
  return http && !url.username && !url.password
}

function parseSafeUrl(raw: string, base?: string) {
  try {
    const url = base ? new URL(raw, base) : new URL(raw)
    return hasSafeHttpOrigin(url) ? url : undefined
  } catch {
    return
  }
}

function isNavigableBlogHref(raw: string): boolean {
  return Boolean(safeBlogUrl(raw)) && !/\s/.test(raw) && /^(?:https?:\/\/|\/(?!\/)|#)/i.test(raw)
}

function classifyLocalTarget(raw: string) {
  if (raw.startsWith('#')) {
    return { kind: 'internal' as const, href: raw }
  }
  const url = parseSafeUrl(raw, RELATIVE_BASE)
  if (!url || url.origin !== RELATIVE_BASE || hasUnsafeSiteRoute(raw, url.pathname)) {
    return
  }
  return { kind: 'internal' as const, href: raw }
}

function siteTarget(raw: string, url: URL, safeOrigin: string) {
  if (url.origin === safeOrigin && !hasUnsafeSiteRoute(raw, url.pathname)) {
    return { kind: 'internal' as const, href: raw }
  }
}

function classifyAbsoluteTarget(raw: string, safeOrigin: string, trustedOrigin: boolean) {
  const url = parseSafeUrl(raw)
  if (!url) {
    return
  }
  if (safeOrigin && url.hostname === new URL(safeOrigin).hostname) {
    return siteTarget(raw, url, safeOrigin)
  }
  if (
    !trustedOrigin &&
    (isRestrictedNormalizedPath(extractRawPathname(raw)) ||
      isRestrictedNormalizedPath(url.pathname))
  ) {
    return
  }
  return Object.freeze({
    kind: 'external' as const,
    href: url.href,
    hostname: url.hostname,
    origin: url.origin,
  })
}

function isDirectTarget(raw: string): boolean {
  return PUBLIC_MEDIA.test(raw) || isMailLink(raw)
}

function isLocalHref(raw: string): boolean {
  return raw.startsWith('#') || raw.startsWith('/')
}

function resolveTrustedOrigin(safeOrigin: string, options?: ClassifyTargetOptions): boolean {
  return options?.trustedOrigin ?? Boolean(safeOrigin)
}

/**
 * 分类公开阅读中的导航目标：
 * - 页内锚点与站内相对路径与站点 origin 解耦，确保未配置站点域名时仍正常可点；
 * - 相对路径与同源绝对路径统一拒绝编码分隔符、编码/解码后的反斜杠与控制字符、穿越片段及 /api、/admin；
 * - 绝对 HTTP(S) 链接优先按安全归一化后的 origin 判定同站/受限路由；未配置受信任 origin 时保守拦截受限路径；
 * - 外链目标返回冻结对象，确认框与实际跳转消费同一次解析结果。
 */
export function classifyTarget(
  raw: string | undefined,
  origin = '',
  options?: ClassifyTargetOptions,
) {
  if (!raw) {
    return
  }
  if (isDirectTarget(raw)) {
    return { kind: 'direct' as const, href: raw }
  }
  if (!isNavigableBlogHref(raw)) {
    return
  }
  if (isLocalHref(raw)) {
    return classifyLocalTarget(raw)
  }
  const safeOrigin = getSafeSiteOrigin(origin)
  return classifyAbsoluteTarget(raw, safeOrigin, resolveTrustedOrigin(safeOrigin, options))
}

export function publicImage(raw?: string) {
  return raw && PUBLIC_MEDIA.test(raw) ? raw : undefined
}
