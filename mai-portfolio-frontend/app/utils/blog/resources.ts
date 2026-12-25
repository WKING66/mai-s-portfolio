import type { InjectionKey } from 'vue'
import type { DocumentResource } from '../../api/blogs'

export const PREVIEW_TARGET: InjectionKey<(uri: string, image: boolean) => string | undefined> =
  Symbol('preview-target')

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

/** API 投影同样是不可信输入；只允许 Web 地址及站内地址，拒绝脚本、data 与协议相对地址。 */
export function safeBlogUrl(rawUrl: string | null | undefined, image = false): string | undefined {
  if (
    !rawUrl ||
    Array.from(rawUrl).some((character) => character === '\\' || character.charCodeAt(0) <= 0x1f)
  ) {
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

const PUBLIC_MEDIA = /^\/api\/v1\/media\/public\/[1-9]\d*\/[a-f0-9]{32}$/

/** SSR 和浏览器只使用配置来源，确认框消费同一次解析得到的不可变地址。 */
export function classifyTarget(raw: string | undefined, origin: string) {
  if (!raw || !origin) {
    return
  }
  if (PUBLIC_MEDIA.test(raw) || isMailLink(raw)) {
    return { kind: 'direct' as const, href: raw }
  }
  const url = parseNavigation(raw, origin)
  if (!url) {
    return
  }
  if (url.hostname === new URL(origin).hostname) {
    return siteTarget(raw, url, origin)
  }
  return Object.freeze({
    kind: 'external' as const,
    href: url.href,
    hostname: url.hostname,
    origin: url.origin,
  })
}

function siteTarget(raw: string, url: URL, origin: string) {
  if (url.origin === origin && !/^\/(?:api|admin)(?:\/|$)/i.test(url.pathname)) {
    return { kind: 'internal' as const, href: raw }
  }
}

function parseNavigation(raw: string, origin: string) {
  if (!safeBlogUrl(raw) || /\s/.test(raw) || !/^(?:https?:\/\/|\/|#)/i.test(raw)) {
    return
  }
  try {
    const url = new URL(raw, origin)
    if (!url.username && !url.password) {
      return url
    }
  } catch {
    return
  }
}

export function publicImage(raw?: string) {
  return raw && PUBLIC_MEDIA.test(raw) ? raw : undefined
}
