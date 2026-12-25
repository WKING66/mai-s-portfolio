import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, ref, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../../../app/api/request'
import { BLOG_IMPORT_PROTOCOL } from '../../../app/api/blogs'
import {
  BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING,
  classifyBlogImportFailure,
} from '../../../app/utils/blog/importRetry'

vi.mock('#app', () => ({}))

const panelSource = readFileSync(
  new URL('../../../app/components/blog/BlogImportPanel.vue', import.meta.url),
  'utf8',
)
const panelScript = transpileModule(
  parse(panelSource).descriptor.scriptSetup!.content.replace(
    /^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm,
    '',
  ),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

function mountImportPanelBehavior(importDocumentMock: ReturnType<typeof vi.fn>) {
  let uuidCounter = 0
  const selectedFile = ref<File | null>(new File(['# demo'], 'demo.md', { type: 'text/markdown' }))
  const selectedResources = ref([])
  const rights = ref(false)
  const revision = ref(1)
  const feedback = { success: vi.fn(), info: vi.fn(), error: vi.fn() }
  const navigateTo = vi.fn().mockResolvedValue(undefined)

  const state = runInNewContext(
    '(function () { ' + panelScript + '; return { importDocument, importWarning }; })()',
    {
      ref,
      computed,
      watch,
      onBeforeUnmount: vi.fn(),
      defineEmits: () => vi.fn(),
      useBlogApi: () => ({ importDocument: importDocumentMock }),
      useFeedback: () => feedback,
      useBlogImportSelection: () => ({
        mode: ref('file'),
        markdown: selectedFile,
        extraFiles: ref([]),
        folderFiles: ref([]),
        bodyPath: ref(''),
        rights,
        revision,
        candidates: ref([]),
        source: selectedFile,
        resources: selectedResources,
        selectionIssue: ref(''),
        reset: vi.fn(),
        changeMode: vi.fn(),
        selectFolder: vi.fn(),
      }),
      MARKDOWN_EXTENSION: '.md',
      ADMIN_PATHS: { blogs: '/admin/blogs' },
      BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING,
      ApiRequestError,
      classifyBlogImportFailure,
      navigateTo,
      crypto: {
        randomUUID: () => `req-${++uuidCounter}`,
      },
    },
  ) as {
    importDocument: () => Promise<void>
    importWarning: { value: string }
  }

  return { ...state, feedback, navigateTo }
}

describe('classifyBlogImportFailure', () => {
  it('treats definite pre-creation 4xx client rejections as retryable with a fresh requestId', () => {
    expect(
      classifyBlogImportFailure(new ApiRequestError('文件格式不支持', 415, 'UNSUPPORTED_MEDIA')),
    ).toBe('explicit_rejection')
    expect(classifyBlogImportFailure(new ApiRequestError('参数校验失败', 400, null))).toBe(
      'explicit_rejection',
    )
    expect(
      classifyBlogImportFailure(new ApiRequestError('文件过大', 413, 'PAYLOAD_TOO_LARGE')),
    ).toBe('explicit_rejection')
    expect(
      classifyBlogImportFailure(new ApiRequestError('校验未通过', 422, 'VALIDATION_ERROR')),
    ).toBe('explicit_rejection')
  })

  it('never rotates requestId on 409 DATA_CONFLICT, 408, 5xx with business code, or network/timeout errors', () => {
    expect(
      classifyBlogImportFailure(
        new ApiRequestError('导入任务冲突', 409, BLOG_IMPORT_PROTOCOL.CONFLICT_CODE),
      ),
    ).toBe('unknown_outcome')
    expect(classifyBlogImportFailure(new ApiRequestError('请求冲突', 409, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new ApiRequestError('请求超时', 408, 'REQUEST_TIMEOUT'))).toBe(
      'unknown_outcome',
    )
    expect(
      classifyBlogImportFailure(new ApiRequestError('服务内部异常', 500, 'IMPORT_FAILED')),
    ).toBe('unknown_outcome')
    expect(classifyBlogImportFailure(new ApiRequestError('网络超时', null, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new ApiRequestError('网关超时', 504, null))).toBe(
      'unknown_outcome',
    )
    expect(classifyBlogImportFailure(new Error('Failed to fetch'))).toBe('unknown_outcome')
  })

  it('preserves the exact same requestId across timeout -> 409 DATA_CONFLICT -> subsequent retry clicks', async () => {
    const importMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiRequestError('请求超时', null, null))
      .mockRejectedValueOnce(
        new ApiRequestError('导入任务已存在', 409, BLOG_IMPORT_PROTOCOL.CONFLICT_CODE),
      )
      .mockRejectedValueOnce(
        new ApiRequestError('导入任务已存在', 409, BLOG_IMPORT_PROTOCOL.CONFLICT_CODE),
      )

    const { importDocument, importWarning, feedback } = mountImportPanelBehavior(importMock)

    await importDocument()
    expect(importWarning.value).toBe(BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING)
    await importDocument()
    expect(importWarning.value).toBe(BLOG_IMPORT_UNKNOWN_OUTCOME_WARNING)
    await importDocument()

    expect(importMock.mock.calls.map((call) => call[3])).toEqual(['req-1', 'req-1', 'req-1'])
    expect(feedback.error).toHaveBeenCalledTimes(3)
  })

  it('rotates requestId after an explicit 4xx rejection so direct retry succeeds without DATA_CONFLICT', async () => {
    const importMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiRequestError('正文为空', 400, 'BAD_REQUEST'))
      .mockResolvedValueOnce({ id: 42, resources: [] })

    const { importDocument, importWarning, navigateTo } = mountImportPanelBehavior(importMock)

    await importDocument()
    expect(importWarning.value).toBe('')
    await importDocument()

    expect(importMock.mock.calls.map((call) => call[3])).toEqual(['req-1', 'req-2'])
    expect(navigateTo).toHaveBeenCalledWith('/admin/blogs/42')
  })
})
