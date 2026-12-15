import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../../../app/api/request'
import { classifyBlogImportFailure } from '../../../app/utils/blog/importRetry'

describe('classifyBlogImportFailure', () => {
  it('treats explicit backend 4xx rejections and structured business errors as retryable with a fresh requestId', () => {
    expect(
      classifyBlogImportFailure(new ApiRequestError('文件格式不支持', 415, 'UNSUPPORTED_MEDIA')),
    ).toBe('explicit_rejection')
    expect(
      classifyBlogImportFailure(new ApiRequestError('请求冲突', 409, 'DATA_CONFLICT')),
    ).toBe('explicit_rejection')
    expect(classifyBlogImportFailure(new ApiRequestError('参数校验失败', 400, null))).toBe(
      'explicit_rejection',
    )
    expect(
      classifyBlogImportFailure(new ApiRequestError('业务校验未通过', 500, 'IMPORT_FAILED')),
    ).toBe('explicit_rejection')
  })

  it('treats network drops, timeouts and unstructured gateway errors as unknown outcome to preserve idempotency', () => {
    expect(classifyBlogImportFailure(new ApiRequestError('网络超时', null, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new ApiRequestError('网关超时', 504, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new ApiRequestError('网关错误', 502, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new ApiRequestError('服务不可用', 503, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new Error('Failed to fetch'))).toBe('unknown_outcome')
  })
})
