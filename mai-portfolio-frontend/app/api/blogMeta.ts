import type { ApiResponse } from './types'

export const BLOG_META_BATCH_SIZE = 50
const BLOG_META_PATH = '/api/v1/blogs/meta'

export interface BlogMeta {
  id: number
  slug: string
  title: string
  publishedAt: string
}

/** 省略 slugs 时读取最新的公开元数据。失败返回 null，成功但无匹配时返回空数组。 */
export async function fetchPublicBlogMeta(
  signal: AbortSignal,
  slugs?: readonly string[],
): Promise<BlogMeta[] | null> {
  const query = new URLSearchParams()
  for (const slug of slugs ?? []) {
    query.append('slugs', slug)
  }
  const url = slugs ? `${BLOG_META_PATH}?${query}` : BLOG_META_PATH
  try {
    const response = await fetch(url, { credentials: 'same-origin', signal })
    if (!response.ok) {
      return null
    }
    const envelope = (await response.json()) as ApiResponse<BlogMeta[]>
    return envelope.code === 'OK' && Array.isArray(envelope.data) ? envelope.data : null
  } catch {
    return null
  }
}
