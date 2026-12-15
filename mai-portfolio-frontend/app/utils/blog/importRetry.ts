import { BLOG_IMPORT_PROTOCOL } from '../../api/blogs'
import { ApiRequestError } from '../../api/request'

export type BlogImportFailureDisposition = 'explicit_rejection' | 'unknown_outcome'

/** 网络中断、超时或导入冲突后引导先核对导入记录与草稿列表，避免在结果未知时盲目重复创建草稿。 */
export const BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING =
  '网络连接中断、请求超时或导入任务冲突，无法确认草稿是否已创建。请先核对导入记录与草稿列表，确认未生成后再重试。'

function isAmbiguousClientError(error: ApiRequestError): boolean {
  return (
    error.code === BLOG_IMPORT_PROTOCOL.CONFLICT_CODE ||
    error.status === BLOG_IMPORT_PROTOCOL.REQUEST_TIMEOUT_STATUS ||
    error.status === BLOG_IMPORT_PROTOCOL.CONFLICT_STATUS
  )
}

function isDefiniteClientRejection(error: ApiRequestError): boolean {
  if (error.status === null || error.status < 400 || error.status >= 500) {
    return false
  }
  return !isAmbiguousClientError(error)
}

/**
 * 区分文档导入失败的两类结果：
 * - explicit_rejection：仅限后端明确在建稿前拒绝的 4xx 校验/权限/格式错误，可清除旧 requestId 直接重试；
 * - unknown_outcome：409 DATA_CONFLICT、408、任何 5xx、网络中断或超时，草稿可能已创建或任务仍在处理，
 *   严禁清除原 requestId，须保留防重并引导核对导入记录与草稿列表。
 */
export function classifyBlogImportFailure(error: unknown): BlogImportFailureDisposition {
  if (!(error instanceof ApiRequestError)) {
    return 'unknown_outcome'
  }
  return isDefiniteClientRejection(error) ? 'explicit_rejection' : 'unknown_outcome'
}
