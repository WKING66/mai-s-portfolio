import type { BlogCard } from '../../api/blogs'
import type { KnowledgeDocumentStatus } from '../../api/knowledgeAdmin'

export interface BlogDeletionCandidate {
  status: BlogCard['status'] | KnowledgeDocumentStatus
  hasPublished?: boolean | null
  hasDraft?: boolean | null
  revision: number | null
}

/** 整篇删除沿用服务端生命周期限制；后端仍会原子校验当前状态和修订号。 */
export function blogDeletionBlocker(article: BlogDeletionCandidate): string {
  if (article.status === 'PUBLISHED') {
    return '请先下架文章，再删除。'
  }
  const hasPublished = article.hasPublished ?? article.status === 'OFFLINE'
  if (hasPublished && article.hasDraft) {
    return '文章仍有工作草稿，请先在正文编辑器发布或丢弃草稿，再删除。'
  }
  if (!Number.isSafeInteger(article.revision) || !article.revision || article.revision < 1) {
    return '缺少有效修订号，请刷新列表后重试。'
  }
  return ''
}
