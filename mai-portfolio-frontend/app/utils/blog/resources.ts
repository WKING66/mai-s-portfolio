import type { InjectionKey } from 'vue'
import type { DocumentResource } from '../../api/blogs'

export const PREVIEW_TARGET: InjectionKey<(uri: string, image: boolean) => string | undefined> =
  Symbol('preview-target')

/** API 投影同样是不可信输入；只允许 Web 地址及站内地址，拒绝脚本、data 与协议相对地址。 */
export function safeBlogUrl(rawUrl: string | null | undefined, image = false): string | undefined {
  if (
    !rawUrl ||
    Array.from(rawUrl).some((character) => character === '\\' || character.charCodeAt(0) <= 0x1f)
  ) {
    return
  }
  let decodedUrl = rawUrl
  try {
    decodedUrl = decodeURIComponent(rawUrl)
  } catch {
    /* 保留原 URL 字面值，由浏览器处理可用地址。 */
  }
  decodedUrl = decodedUrl.trim()
  if (/^(?:https?:\/\/|\/(?!\/)|#)/i.test(decodedUrl) || (!image && /^mailto:/i.test(decodedUrl))) {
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
  if (PUBLIC_MEDIA.test(raw)) {
    return { kind: 'direct' as const, href: raw }
  }
  const url = parseNavigation(raw, origin)
  if (!url) {
    return
  }
  if (url.origin === origin) {
    if (/^\/(?:api|admin)(?:\/|$)/i.test(url.pathname)) {
      return
    }
    return { kind: 'internal' as const, href: raw }
  }
  return Object.freeze({
    kind: 'external' as const,
    href: url.href,
    hostname: url.hostname,
    origin: url.origin,
  })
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
