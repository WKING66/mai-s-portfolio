import { ref, shallowRef } from 'vue'
import type {
  Blog,
  BlogInput,
  BlogContentInput,
  BlogPropertiesInput,
  BlogRevisionInput,
  useBlogApi,
} from '../../../api/blogs'
import { BLOG_WRITE_PROTOCOL, ApiRequestError } from '../../../api/request'
import { editableBlogProperties, sameBlogProperties } from '../../blog/properties'
import { blogSlugIssue } from '../../blog/slug'
import { BLOG_INPUT_LIMITS } from '../../../constants/blogs'
import type { CanvasMetadata, CanvasSaveSnapshot } from './types'

type BlogApi = Pick<
  ReturnType<typeof useBlogApi>,
  'create' | 'saveContent' | 'saveProperties' | 'get' | 'transition'
>
type Action = Parameters<BlogApi['transition']>[1]
type Write =
  | { kind: 'create'; body: BlogInput; fingerprint: string }
  | { kind: 'content'; id: number; body: BlogContentInput; fingerprint: string }
  | { kind: 'properties'; id: number; body: BlogPropertiesInput; fingerprint: string }
export type BlogSaveScope = Write['kind'] | 'transition'

export interface BlogTransitionOptions {
  /** 下架文章时是否彻底清理已有历史向量。 */
  purgeVectorPayload?: boolean
}

function newBindings(post: Blog | null | undefined, bindings: BlogContentInput['resourceBindings']) {
  const bound = new Set(post?.resources.map((resource) => resource.key))
  return bindings.filter((binding) => !bound.has(binding.key))
}

/** 正文和属性独立提交；共享修订与请求队列，响应绝不替换正在编辑的文档。 */
export function createBlogPersistence(
  api: BlogApi,
  initial: Blog | null,
  accepted: (post: Blog, scope: BlogSaveScope) => void,
) {
  const post = shallowRef(initial)
  const busy = ref(false)
  const conflicted = ref(false)
  const latest = shallowRef<Blog | null>(null)
  let pending: Write | undefined
  let pendingAction:
    { action: Action; id: number; body: BlogRevisionInput; fingerprint: string } | undefined
  let queue: Promise<unknown> = Promise.resolve()
  // 串行化正文、属性与状态迁移请求，确保修订号顺序推进；未解除 409 冲突前拒绝后续写入。
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(async () => {
      if (conflicted.value) {
        throw new Error('存在保存冲突，请先核对服务器状态；当前输入仍保留。')
      }
      busy.value = true
      try {
        return await task()
      } finally {
        busy.value = false
      }
    })
    queue = result.catch(() => {})
    return result
  }
  function accept(value: Blog, scope: BlogSaveScope) {
    if (!Number.isSafeInteger(value.revision) || value.revision === null || value.revision < 1) {
      throw new Error('服务器没有返回有效的管理修订号，请重新读取；本地输入已保留。')
    }
    post.value = value
    accepted(value, scope)
  }
  // 区分 409 版本冲突（进入冲突保护并回查服务端最新快照）与普通 4xx 业务拒绝（清空待重放请求以允许修正重提）；
  // 网络异常或 5xx 保留 pending/pendingAction，供下次操作按原 requestId 幂等查证。
  async function failed(cause: unknown): Promise<never> {
    if (
      cause instanceof ApiRequestError &&
      cause.status === BLOG_WRITE_PROTOCOL.conflict &&
      cause.code !== BLOG_WRITE_PROTOCOL.slugConflict
    ) {
      conflicted.value = true
      if (post.value) {
        try {
          latest.value = await api.get(post.value.id)
        } catch {
          /* 读取失败仍保留输入与覆盖保护。 */
        }
      }
      throw new Error('服务器写入冲突，本地输入已保留。请核对后重新读取，不能直接覆盖。')
    }
    if (
      cause instanceof ApiRequestError &&
      cause.status &&
      cause.status >= BLOG_WRITE_PROTOCOL.clientErrorStart &&
      cause.status < BLOG_WRITE_PROTOCOL.serverErrorStart
    ) {
      pending = undefined
      pendingAction = undefined
    }
    throw cause
  }
  async function sendPending() {
    const request = pending!
    let value: Blog
    if (request.kind === 'create') {
      value = await api.create(request.body)
    } else if (request.kind === 'content') {
      value = await api.saveContent(request.id, request.body)
    } else {
      value = await api.saveProperties(request.id, request.body)
    }
    accept(value, request.kind)
    pending = undefined
  }
  // 发起新写入前先确认上次未决请求：存在未决状态迁移时阻断普通写入，存在未决普通写入时先按原 requestId 重放；
  // 若重放内容与本次指纹一致则直接复用结果，避免重复提交。
  async function confirmPending(fingerprint: string) {
    if (pendingAction) {
      throw new Error('上次发布状态尚未确认，请先重试该状态操作；本地输入已保留。')
    }
    if (!pending) {
      return false
    }
    const same = pending.fingerprint === fingerprint
    await sendPending()
    return same
  }
  function fields(metadata: CanvasMetadata) {
    return {
      title: metadata.title,
      summary: metadata.summary,
      slug: metadata.slug === post.value?.slug || metadata.slug.trim() ? metadata.slug : '',
      allowDownload: metadata.allowDownload,
      tagIds: Array.from(metadata.tagIds ?? []),
    }
  }
  function knowledgeOptions(metadata: CanvasMetadata) {
    const options: Pick<
      BlogPropertiesInput,
      'visibilityLevel' | 'aiIndexEnabled' | 'purgeVectorPayload'
    > = {}
    if (metadata.visibilityLevel !== undefined) {
      options.visibilityLevel = metadata.visibilityLevel
    }
    if (metadata.aiIndexEnabled !== undefined) {
      options.aiIndexEnabled = metadata.aiIndexEnabled
    }
    if (metadata.purgeVectorPayload !== undefined) {
      options.purgeVectorPayload = metadata.purgeVectorPayload
    }
    return options
  }
  function transitionPayload(action: Action, options?: BlogTransitionOptions) {
    // 仅下架动作透传向量清理开关，并与动作名一起参与未决操作指纹比对。
    const actionExtras: Pick<BlogRevisionInput, 'purgeVectorPayload'> = {}
    if (action === 'unpublish' && options?.purgeVectorPayload === true) {
      actionExtras.purgeVectorPayload = true
    }
    const fingerprint = JSON.stringify([action, actionExtras])
    if (
      pendingAction &&
      (pendingAction.action !== action || pendingAction.fingerprint !== fingerprint)
    ) {
      throw new Error('上次状态操作尚未确认，请先重试该操作。')
    }
    return { actionExtras, fingerprint }
  }
  return {
    post,
    busy,
    conflicted,
    latest,
    adapter: {
      save(snapshot: CanvasSaveSnapshot) {
        const body = {
          content: snapshot.markdown,
          remoteRightsConfirmed: snapshot.metadata.remoteRightsConfirmed,
        }
        return serial<undefined | 'unchanged'>(async () => {
          if (typeof body.content !== 'string') {
            throw new Error('正文尚未通过 Markdown 校验。')
          }
          const content = {
            resourceBindings: snapshot.resourceBindings ?? [],
            content: body.content,
            remoteRightsConfirmed: body.remoteRightsConfirmed,
          }
          const fingerprint = JSON.stringify(['content', content])
          try {
            // 先幂等查证上次未决写入，确认后再读取最新 post 与 revision。
            if (await confirmPending(fingerprint)) {
              return
            }
            // 未决请求确认后再排除仍在当前版本的键。会话回执保留已删除键供 Undo。
            content.resourceBindings = newBindings(post.value, content.resourceBindings)
            // 已有文章且正文未变化、资源也已就绪时直接短路，不产生无效修订。
            if (post.value) {
              if (post.value.content === content.content && !content.resourceBindings.length) {
                return 'unchanged'
              }
              pending = {
                kind: 'content',
                id: post.value.id,
                fingerprint,
                body: {
                  ...content,
                  revision: post.value.revision!,
                  requestId: crypto.randomUUID(),
                },
              }
            } else {
              // 正文首次保存只建空属性草稿，不夹带尚未提交的设置表单。
              pending = {
                kind: 'create',
                fingerprint,
                body: {
                  ...content,
                  title: '',
                  summary: '',
                  slug: '',
                  tagIds: [],
                  allowDownload: true,
                  requestId: crypto.randomUUID(),
                },
              }
            }
            await sendPending()
          } catch (cause) {
            await failed(cause)
          }
        })
      },
    },
    saveProperties(metadata: CanvasMetadata) {
      const properties = fields(metadata)
      const knowledge = knowledgeOptions(metadata)
      const hasKnowledgeOptions = Object.keys(knowledge).length > 0
      return serial(async () => {
        // 先校验基础属性（slug、标题与摘要长度），不合法直接拒绝不触发网络请求。
        const issue =
          properties.slug !== (post.value?.slug ?? '') ? blogSlugIssue(properties.slug) : ''
        if (issue) {
          throw new Error(issue)
        }
        if (properties.title.length > BLOG_INPUT_LIMITS.title) {
          throw new Error(`标题最多 ${BLOG_INPUT_LIMITS.title} 字。`)
        }
        if (properties.summary.length > BLOG_INPUT_LIMITS.summary) {
          throw new Error(`摘要最多 ${BLOG_INPUT_LIMITS.summary} 字。`)
        }
        const payloadProperties = { ...properties, ...knowledge }
        const fingerprint = JSON.stringify(['properties', payloadProperties])
        try {
          // 必须先幂等查证上次未决写入，待 post 与 revision 更新后再决定是否发起本次保存。
          if (await confirmPending(fingerprint)) {
            return
          }
          const current = post.value
          if (current) {
            // 仅当无显式知识库配置且基础属性完全未变时短路跳过；带显式知识配置项时必须透传服务端。
            if (
              !hasKnowledgeOptions &&
              sameBlogProperties(properties, editableBlogProperties(current))
            ) {
              return
            }
            pending = {
              kind: 'properties',
              id: current.id,
              fingerprint,
              body: {
                ...payloadProperties,
                revision: current.revision!,
                requestId: crypto.randomUUID(),
              },
            }
          } else {
            // 尚未创建草稿时先存属性，以空正文建草稿。
            pending = {
              kind: 'create',
              fingerprint,
              body: {
                ...properties,
                content: '',
                resourceBindings: [],
                remoteRightsConfirmed: false,
                requestId: crypto.randomUUID(),
              },
            }
          }
          await sendPending()
        } catch (cause) {
          await failed(cause)
        }
      })
    },
    transition(action: Action, options?: BlogTransitionOptions) {
      return serial(async () => {
        // 状态迁移前要求已有持久化草稿且无未确认的普通写入。
        if (!post.value || pending) {
          throw new Error('请先完成草稿保存，再操作发布状态。')
        }
        const { actionExtras, fingerprint } = transitionPayload(action, options)
        // 复用未决 pendingAction 的原 requestId 幂等重试，避免重复触发状态流转。
        pendingAction ??= {
          action,
          id: post.value.id,
          fingerprint,
          body: {
            revision: post.value.revision!,
            requestId: crypto.randomUUID(),
            ...actionExtras,
          },
        }
        try {
          accept(await api.transition(pendingAction.id, action, pendingAction.body), 'transition')
          pendingAction = undefined
        } catch (cause) {
          await failed(cause)
        }
      })
    },
  }
}
