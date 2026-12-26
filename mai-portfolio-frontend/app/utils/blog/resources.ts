import { DOCUMENT_RESOURCE_REFERENCE_PREFIX } from '../../constants/blogs'
import { ASSET_REFERENCE_PREFIX } from '../../constants/assets'
import type { InjectionKey, Ref } from 'vue'
import type { DocumentResource } from '../../api/blogs'

const UNAVAILABLE_RESOURCE = '#resource-unavailable'
const DIRECT_CONTACT_SCHEME = /^(?:mailto:[^?\s]+(?:\?[^\s]+)?|tel:[^?\s]+)$/i

export const BLOG_RESOURCES: InjectionKey<Ref<DocumentResource[]>> = Symbol('blog-resources')

function hasUnsafeControlOrBackslash(value: string) {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return character === '\\' || code <= 0x1f || (code >= 0x7f && code <= 0x9f)
  })
}

function decodeStrict(rawUrl: string): string | undefined {
  try {
    return decodeURIComponent(rawUrl)
  } catch {
    return
  }
}

function isSafeContactLink(rawUrl: string): boolean {
  if (!DIRECT_CONTACT_SCHEME.test(rawUrl)) {
    return false
  }
  const decoded = decodeStrict(rawUrl)
  if (!decoded || hasUnsafeControlOrBackslash(decoded)) {
    return false
  }
  return DIRECT_CONTACT_SCHEME.test(decoded.split('?')[0]!)
}

function isSafeDirectLink(rawUrl: string, decodedUrl: string) {
  return decodedUrl.startsWith('#') || isSafeContactLink(rawUrl)
}

function decodeSafely(rawUrl: string) {
  try {
    return decodeURIComponent(rawUrl).trim()
  } catch {
    /* 保留原 URL 字面值，由浏览器处理可用地址。 */
    return rawUrl.trim()
  }
}

function isAllowedHref(rawUrl: string, decodedUrl: string, image: boolean) {
  if (/^(?:https?:\/\/|\/(?!\/))/i.test(decodedUrl)) {
    return true
  }
  return !image && isSafeDirectLink(rawUrl, decodedUrl)
}

/** API 投影同样是不可信输入；只允许 Web 地址及站内地址，拒绝脚本、data 与协议相对地址。 */
export function safeBlogUrl(rawUrl: string | null | undefined, image = false): string | undefined {
  if (!rawUrl || hasUnsafeControlOrBackslash(rawUrl)) {
    return
  }
  const decodedUrl = decodeSafely(rawUrl)
  if (decodedUrl === UNAVAILABLE_RESOURCE) {
    return
  }
  return isAllowedHref(rawUrl, decodedUrl, image) ? rawUrl : undefined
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
  if (!/^(?:resource|asset):\/\//.test(uri)) {
    return safeBlogUrl(uri, image)
  }
  const resource = resources.find((item) =>
    uri.startsWith(DOCUMENT_RESOURCE_REFERENCE_PREFIX)
      ? item.key === uri.slice(DOCUMENT_RESOURCE_REFERENCE_PREFIX.length)
      : String(item.assetId) === uri.slice(ASSET_REFERENCE_PREFIX.length),
  )
  if (!resource || resource.status !== 'READY' || (image && resource.type !== 'IMAGE')) {
    return
  }
  return safeBlogUrl(resource.resourceUrl, image)
}

function allowedPath(path: string) {
  const decoded = decodeURIComponent(path.split(/[?#]/)[0]!).replace(/\/(?:\.\/)+/g, '/')
  return (
    !/^\/(?:\/|api(?:\/|$)|admin(?:\/|$))/i.test(decoded) &&
    !decoded.includes('\\') &&
    !decoded.split('/').includes('..')
  )
}

function allowedWebUrl(url: URL) {
  const host = url.hostname
  if (url.username || url.password || url.port || (!host.includes('.') && !host.startsWith('['))) {
    return false
  }
  if (
    /^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[(?:::|f[cd]|fe[89ab]))|\.local$|\.internal$|\.localhost$/i.test(
      host,
    )
  ) {
    return false
  }
  return !Array.from(url.searchParams.keys()).some((key) =>
    /^(?:signature|sig|ossaccesskeyid|x-(?:amz|goog|oss|cos)-.*|q-signature)$/i.test(key),
  )
}

function classifyHttpOrRelativeLink(href: string, origin: string) {
  if (href.startsWith('/')) {
    return allowedPath(href) ? { href } : undefined
  }
  if (/^https?:\/\//i.test(href)) {
    return classifyWebUrl(href, origin)
  }
}

export function classifyBlogLink(
  href: string | undefined,
  origin: string,
): { href: string; hostname?: string } | undefined {
  if (!href || href === UNAVAILABLE_RESOURCE || hasUnsafeControlOrBackslash(href)) {
    return
  }
  if (href.startsWith('#') || isSafeContactLink(href)) {
    return { href }
  }
  try {
    return classifyHttpOrRelativeLink(href, origin)
  } catch {
    return
  }
}

function classifyWebUrl(href: string, origin: string) {
  const url = new URL(href)
  if (url.origin === origin && !url.username && !url.password) {
    return allowedPath(url.pathname) ? { href } : undefined
  }
  if (allowedWebUrl(url)) {
    return { href, hostname: url.hostname }
  }
}
