import { ApiRequestError } from '../../api/request'

export type BlogImportFailureDisposition = 'explicit_rejection' | 'unknown_outcome'

const UNKNOWN_OUTCOME_GATEWAY_STATUSES = new Set([502, 503, 504])

/** 网络中断或超时后引导先核对导入记录与草稿列表，避免在结果未知时盲目重复提交。 */
export const BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING =
  '网络连接中断或请求超时，无法确认草稿是否已创建。请先核对导入记录与草稿列表，确认未生成后再重试。'

function isGatewayUnknownOutcome(error: ApiRequestError): boolean {
  return error.status !== null && UNKNOWN_OUTCOME_GATEWAY_STATUSES.has(error.status) && !error.code
}

function isExplicitBackendRejection(error: ApiRequestError): boolean {
  if (error.code !== null) {
    return true
  }
  return error.status !== null && error.status >= 400 && error.status < 500
}

/**
 * 区分文档导入失败的两类结果：
 * - explicit_rejection：后端已明确拒绝且未创建草稿，可清除旧 requestId 直接重试，避免再次点击报 DATA_CONFLICT；
 * - unknown_outcome：网络中断、超时或无业务码网关异常，后端可能已提交事务，须保留原 requestId 与防重提示。
 */
export function classifyBlogImportFailure(error: unknown): BlogImportFailureDisposition {
  if (!(error instanceof ApiRequestError) || isGatewayUnknownOutcome(error)) {
    return 'unknown_outcome'
  }
  return isExplicitBackendRejection(error) ? 'explicit_rejection' : 'unknown_outcome'
}
