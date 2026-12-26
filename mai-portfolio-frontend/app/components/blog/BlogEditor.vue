<script setup lang="ts">
import { markRaw, shallowRef } from 'vue'
import { useBlogApi, type Blog, type BlogTag, type DocumentResource } from '../../api/blogs'
import { useAssetApi } from '../../api/assets'
import { editableBlogProperties } from '../../utils/blog/properties'
import { createCanvasValidator } from '../../utils/editor/markdown/validationClient'
import {
  createBlogPersistence,
  type BlogSaveScope,
} from '../../utils/editor/session/blogPersistence'
import { createCanvasResources } from '../../utils/editor/session/canvasResources'
import type { CanvasMetadata } from '../../utils/editor/session/types'
import type { JSONContent } from '@tiptap/core'
import { ADMIN_PATHS } from '../../constants/admin'
import { CANVAS_LOADING } from '../../utils/editor/session/canvasLoading'

const props = defineProps<{ id: number | null }>()
const editorLoading = inject(CANVAS_LOADING, undefined)
const hasLoadingHost = editorLoading !== undefined
const api = useBlogApi()
const assets = useAssetApi()
const feedback = useFeedback()
const importer = createCanvasValidator()
const workbench = useTemplateRef('workbench')
const failures = computed(() => workbench.value?.failures ?? [])
const expanded = ref(true)
const metadata = ref<CanvasMetadata>({
  ...editableBlogProperties(null),
  remoteRightsConfirmed: false,
})
const resources = shallowRef<DocumentResource[]>([])
const uploaded = shallowRef<DocumentResource[]>([])
const tags = shallowRef<BlogTag[]>([])
const initialContent = shallowRef<JSONContent>()
const session = shallowRef<ReturnType<typeof createBlogPersistence>>()
const persistence = shallowRef<{
  adapter: ReturnType<typeof createBlogPersistence>['adapter']
  resources: ReturnType<typeof createCanvasResources>
  saveProperties: (metadata: CanvasMetadata) => Promise<void>
}>()
const loading = ref(true)
const loadError = ref('')
const documentKey = ref(0)
const savedPost = computed(() => session.value?.post.value)
const previewResources = computed(() => [...resources.value, ...uploaded.value])
const reloadOpen = ref(false)
const publication = ref<'publish' | 'unpublish' | 'restore'>('publish')
const publicationOpen = ref(false)
const publicationPurgeVectors = ref(false)
function askPublication(action: typeof publication.value) {
  publication.value = action
  publicationPurgeVectors.value = false
  publicationOpen.value = true
}
let generation = 0
let disposed = false

function received(post: Blog, scope: BlogSaveScope) {
  if (scope !== 'properties') {
    // 保存会裁掉已移除的引用，保留本会话的失败记录供原生撤销恢复。
    const latest = new Set(post.resources.map((r) => r.key))
    resources.value = [
      ...post.resources,
      ...resources.value.filter((r) => r.status !== 'READY' && !latest.has(r.key)),
    ]
    workbench.value?.acceptResources(post.resources)
  }
  if (scope === 'properties' || scope === 'create') {
    metadata.value = { ...metadata.value, ...editableBlogProperties(post) }
  }
  if (post.previewIssue || !post.resourcesReady) {
    feedback.info(post.previewIssue || '正文已保存，部分资源尚未就绪。')
  }
  // new 与 id 共用同一路由组件；只替换 URL，不卸载画布、不清空保存期间的新输入。
  if (props.id === null && !disposed) {
    void navigateTo(`${ADMIN_PATHS.blogs}/${post.id}`, { replace: true })
  }
}

function createSessionResources(current: number) {
  return createCanvasResources(async (file, image) => {
    const type = image ? 'IMAGE' : 'ATTACHMENT'
    const asset = await assets.upload(file, type)
    if (disposed || current !== generation) {
      throw new Error('编辑会话已经关闭。')
    }
    uploaded.value = [
      ...uploaded.value,
      {
        key: 'pending-asset-' + asset.id,
        type,
        status: 'READY',
        assetId: asset.id,
        resourceUrl: asset.resourceUrl,
        originalUri: null,
        filename: file.name,
        contentType: asset.contentType,
      },
    ]
    return 'asset://' + asset.id
  })
}

function installSession(post: Blog | null, document: JSONContent, current: number) {
  resources.value = post?.resources ?? []
  uploaded.value = []
  persistence.value?.resources.dispose()
  const local = createSessionResources(current)
  session.value = markRaw(createBlogPersistence(api, post, received))
  persistence.value = markRaw({
    adapter: session.value.adapter,
    resources: local,
    saveProperties: session.value.saveProperties,
  })
  initialContent.value = markRaw(document)
  if (editorLoading) {
    editorLoading.value = {
      phase: '正在装载文章',
      loaded: 0,
      total: document.content?.length || undefined,
    }
  }
  documentKey.value++
}

async function load() {
  const current = ++generation
  loading.value = true
  loadError.value = ''
  if (editorLoading) {
    editorLoading.value = { phase: '正在读取文章' }
  }
  try {
    const post = props.id === null ? null : await api.get(props.id)
    if (disposed || current !== generation) {
      return
    }
    if (
      post &&
      (post.revision === null || !Number.isSafeInteger(post.revision) || post.revision < 1)
    ) {
      throw new Error('管理修订信息缺失，无法安全保存。请重新读取。')
    }
    if (editorLoading) {
      editorLoading.value = { phase: '正在解析文章' }
    }
    const result = await importer.check({
      kind: 'canvas-import',
      markdown: post?.content ?? '',
      resources: post?.resources ?? [],
    })
    if (result.kind !== 'canvas-import') {
      throw new Error('正文加载结果不匹配。')
    }
    if (disposed || current !== generation) {
      return
    }
    metadata.value = { ...editableBlogProperties(post), remoteRightsConfirmed: false }
    installSession(post, result.document, current)
    // 标签读取失败不清空正文中的既有标签；保留当前标签并允许重试目录。
    tags.value = post?.tags ?? []
    void loadTags(current)
  } catch (cause) {
    if (!disposed && current === generation) {
      loadError.value = cause instanceof Error ? cause.message : '文章读取失败，请重试。'
      if (editorLoading) {
        editorLoading.value = null
      }
    }
  } finally {
    if (!disposed && current === generation) {
      loading.value = false
    }
  }
}
async function loadTags(current = generation) {
  try {
    const result = await api.tags()
    if (!disposed && current === generation) {
      const existing = savedPost.value?.tags ?? []
      tags.value = [...new Map([...existing, ...result].map((tag) => [tag.id, tag])).values()]
    }
  } catch (cause) {
    if (!disposed && current === generation) {
      feedback.error(cause)
    }
  }
}
onMounted(load)
watch(
  () => props.id,
  (id) => {
    if (id !== session.value?.post.value?.id) {
      void load()
    }
  },
)
onBeforeRouteUpdate(async (to) => {
  if (to.params.id === String(savedPost.value?.id)) {
    return true
  }
  return (await workbench.value?.requestLeave()) ?? true
})
async function reload() {
  reloadOpen.value = false
  if (workbench.value && !(await workbench.value.requestLeave())) {
    return
  }
  await load()
}
function hasPendingEdits() {
  return workbench.value?.isDirty() || workbench.value?.isSaving()
}
async function confirmPublication() {
  const action = publication.value
  const purgeVectorPayload = publicationPurgeVectors.value
  publicationOpen.value = false
  if (!action || !session.value || hasPendingEdits()) {
    return
  }
  try {
    await session.value.transition(
      action,
      action === 'unpublish' ? { purgeVectorPayload } : undefined,
    )
    const messages = {
      publish: '草稿已发布。',
      restore: '已恢复最近正式正文，草稿未发布。',
      unpublish: '文章已下架。',
    }
    feedback.success(messages[action])
  } catch (cause) {
    feedback.error(cause)
  }
}
async function downloadSaved() {
  if (!savedPost.value || hasPendingEdits()) {
    return
  }
  try {
    await api.download(savedPost.value.id, false, true)
  } catch (cause) {
    feedback.error(cause)
  }
}
onBeforeUnmount(() => {
  disposed = true
  generation++
  importer.dispose()
  persistence.value?.resources.dispose()
})
</script>
<template>
  <section class="blog-editor">
    <template v-if="loading">
      <EditorCanvasLoading v-if="!hasLoadingHost" phase="正在读取文章" />
    </template>
    <UCard v-else-if="loadError" role="alert">
      <p class="mb-4">{{ loadError }}</p>
      <UButton @click="load">重新读取</UButton>
    </UCard>
    <div v-else class="flex min-h-0 flex-1 flex-col">
      <section
        v-if="failures.length || (savedPost && !savedPost.resourcesReady && !hasPendingEdits())"
        class="shrink-0 rounded-lg bg-warning/10 p-2 text-sm"
      >
        <div class="flex items-center justify-between gap-2">
          <button
            v-if="failures.length"
            type="button"
            class="text-left font-medium"
            :aria-expanded="expanded"
            @click="expanded = !expanded"
          >
            <UIcon :name="expanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />
            {{ failures.length }} 个资源加载失败 · 点击任意行直达正文修复
          </button>
          <span v-else>已保存的草稿仍有资源未就绪，暂时无法发布。</span>
          <UButton
            color="warning"
            variant="soft"
            :disabled="
              !workbench || session?.busy.value || session?.conflicted.value || workbench.isSaving()
            "
            @click="workbench?.retryResources()"
            >重试资源处理</UButton
          >
        </div>
        <div v-if="failures.length && expanded" class="max-h-[20dvh] overflow-auto">
          <button
            v-for="row in failures"
            :key="row.resource.key"
            type="button"
            class="flex w-full flex-wrap items-center gap-2 rounded p-2 text-left hover:bg-warning/10"
            @click="workbench?.locateFailure(row)"
          >
            <UIcon :name="row.image ? 'i-lucide-image' : 'i-lucide-paperclip'" />
            <strong class="max-w-48 truncate">{{
              row.resource.filename ||
              row.resource.originalUri?.split(/[\\/]/).pop() ||
              row.resource.key
            }}</strong>
            <code class="min-w-20 flex-1 truncate text-xs">{{ row.resource.originalUri }}</code>
            <span class="text-xs text-warning"
              >资源加载失败，无法自动转存 <code>ResourceLoadException</code></span
            >
          </button>
        </div>
      </section>
      <UAlert
        v-if="session?.conflicted.value"
        color="warning"
        title="服务器内容发生冲突"
        description="本地输入已保留。可先导出当前 Markdown，再重新读取服务器内容进行核对。"
      />
      <ClientOnly>
        <LazyEditorImmersiveWorkbench
          v-if="initialContent && persistence"
          :key="documentKey"
          ref="workbench"
          v-model:metadata="metadata"
          :initial-content="initialContent"
          :resources="previewResources"
          :published-at="savedPost?.publishedAt"
          :updated-at="savedPost?.updatedAt"
          :persistence="persistence"
          :unsaved="!savedPost"
          :slug-locked="savedPost?.hasPublished"
          :tags="tags"
          :state-label="
            savedPost?.hasDraft
              ? '草稿 · 发布后生效'
              : savedPost?.hasPublished
                ? '正式正文 · 编辑后保存为草稿'
                : '新建草稿'
          "
        >
          <template #actions="{ dirty, saving, ready }">
            <UButton
              v-if="savedPost?.hasDraft"
              size="sm"
              :disabled="
                dirty ||
                saving ||
                !ready ||
                session?.busy.value ||
                session?.conflicted.value ||
                !savedPost.resourcesReady ||
                !(savedPost.title ?? '').trim() ||
                !savedPost.slug ||
                !savedPost.content.trim()
              "
              @click="askPublication('publish')"
              >发布草稿</UButton
            >
            <UDropdownMenu
              :items="[
                { label: '返回文章列表', to: `${ADMIN_PATHS.knowledge}#knowledge-list` },
                {
                  label: '查看公开文章',
                  to: savedPost?.status === 'PUBLISHED' ? '/blog/' + savedPost.slug : undefined,
                  disabled: savedPost?.status !== 'PUBLISHED',
                },
                {
                  label: '导出服务器已保存正文',
                  disabled: !savedPost || dirty || saving,
                  onSelect: downloadSaved,
                },
                {
                  label: '重新读取服务器内容',
                  disabled: saving || session?.busy.value,
                  onSelect: () => {
                    reloadOpen = true
                  },
                },
                { label: '重新读取标签目录', onSelect: () => loadTags() },
                {
                  label: '下架文章',
                  disabled:
                    savedPost?.status !== 'PUBLISHED' || dirty || saving || session?.busy.value,
                  onSelect: () => {
                    askPublication('unpublish')
                  },
                },
                {
                  label: '恢复最近正式正文',
                  disabled:
                    !savedPost?.hasPublished ||
                    savedPost.status === 'PUBLISHED' ||
                    dirty ||
                    saving ||
                    session?.busy.value,
                  onSelect: () => {
                    askPublication('restore')
                  },
                },
              ]"
            >
              <UButton
                icon="i-lucide-ellipsis"
                color="neutral"
                variant="ghost"
                aria-label="文章操作"
              />
            </UDropdownMenu>
          </template>
        </LazyEditorImmersiveWorkbench>
        <template #fallback><EditorCanvasLoading v-if="!hasLoadingHost" /></template>
      </ClientOnly>
    </div>
    <UModal
      v-model:open="publicationOpen"
      :title="
        publication === 'publish'
          ? '发布已保存草稿？'
          : publication === 'restore'
            ? '恢复最近正式正文？'
            : '下架文章？'
      "
      :description="
        publication === 'publish'
          ? '将已保存草稿替换为公开正文，发布前请确认标题、地址和内容。'
          : publication === 'restore'
            ? '恢复公开入口，保留工作草稿，不发布草稿中的修改。'
            : '关闭公开入口，保留正式正文和工作草稿。'
      "
    >
      <template #body>
        <div
          v-if="publication === 'unpublish'"
          class="rounded-lg border border-default bg-elevated/40 px-3.5 py-2.5"
        >
          <USwitch
            v-model="publicationPurgeVectors"
            color="error"
            label="下架时同时彻底清理已有知识索引向量"
            description="关闭时仅撤回检索授权；开启后将通过同步队列彻底删除该文历史向量。"
          />
        </div>
      </template>
      <template #footer
        ><UButton color="neutral" variant="ghost" @click="publicationOpen = false">取消</UButton
        ><UButton @click="confirmPublication">确认</UButton></template
      >
    </UModal>
    <UModal
      v-model:open="reloadOpen"
      title="重新读取服务器内容？"
      description="先处理当前未保存输入，再读取服务器最新内容。"
    >
      <template #footer
        ><UButton color="neutral" variant="ghost" @click="reloadOpen = false">取消</UButton
        ><UButton @click="reload">继续</UButton></template
      >
    </UModal>
  </section>
</template>

<style scoped>
.blog-editor {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
</style>
