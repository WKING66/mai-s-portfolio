import type { InjectionKey, Ref } from 'vue'
import type { DocumentResource } from '../../api/blogs'

export const BLOG_RESOURCES: InjectionKey<Ref<DocumentResource[]>> = Symbol('blog-resources')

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

// 保存前按资产编号、保存后按版本内的资源键查找同一条附件元数据。
export function findBlogResource(uri: string | undefined, resources: DocumentResource[]) {
  if (uri?.startsWith('resource://')) {
    return resources.find((item) => item.key === uri.slice(11))
  }
  if (uri?.startsWith('asset://')) {
    return resources.find((item) => item.assetId != null && String(item.assetId) === uri.slice(8))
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
  if (!/^(?:resource|asset):\/\//.test(uri)) {
    return safeBlogUrl(uri, image)
  }
  const resource = findBlogResource(uri, resources)
  if (!resource || resource.status !== 'READY' || (image && resource.type !== 'IMAGE')) {
    return
  }
  return safeBlogUrl(resource.resourceUrl, image)
}
