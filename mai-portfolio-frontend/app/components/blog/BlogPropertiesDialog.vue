<script setup lang="ts">
import { useBlogApi, type BlogTag } from '../../api/blogs'
import { useKnowledgeAdminApi, type KnowledgeDocumentIndex } from '../../api/knowledgeAdmin'
import { createBlogPersistence } from '../../utils/editor/session/blogPersistence'
import type { CanvasMetadata } from '../../utils/editor/session/types'
import {
  buildBlogPropertiesSubmission,
  sameBlogProperties,
  validateBlogProperties,
  type BlogProperties,
} from '../../utils/blog/properties'
import { buildModeToCode, visibilityLevelToCode } from '../../utils/knowledge/presentation'

/**
 * 博客属性弹窗：统一用于博客管理列表与知识索引管理列表。
 * 打开时根据文章关联的 documentId 读取当前知识索引策略并回显，保存后通知父列表刷新。
 */
const props = defineProps<{ articleId: number }>()
const emit = defineEmits<{ close: []; saved: [] }>()

const api = useBlogApi()
const knowledgeApi = useKnowledgeAdminApi()
const feedback = useFeedback()

const session = shallowRef<ReturnType<typeof createBlogPersistence>>()
const knowledgeDoc = shallowRef<KnowledgeDocumentIndex | null>(null)
const knowledgeError = ref('')
const tags = ref<BlogTag[]>([])
const loading = ref(true)
const error = ref('')

const fields = reactive<CanvasMetadata & BlogProperties>({
  title: '',
  slug: '',
  summary: '',
  tagIds: [],
  allowDownload: true,
  remoteRightsConfirmed: false,
  visibilityLevel: undefined,
  aiIndexEnabled: undefined,
  indexBuildMode: undefined,
  purgeVectorPayload: undefined,
})

const baseline = shallowRef<BlogProperties>()
const dirty = computed(() => !!baseline.value && !sameBlogProperties(fields, baseline.value))
const saving = computed(() => session.value?.busy.value === true)
const pending = computed(() => loading.value || saving.value)
const knowledgeEnabled = computed(() => {
  const docId = session.value?.post.value?.documentId
  return typeof docId === 'number' && Number.isSafeInteger(docId) && docId > 0
})
const { leaveOpen, requestLeave, decideLeave } = useAdminFormLeave(dirty, saving)
let disposed = false

function snapshotFields(): BlogProperties {
  return {
    title: fields.title,
    slug: fields.slug,
    summary: fields.summary,
    tagIds: [...fields.tagIds],
    allowDownload: fields.allowDownload,
    visibilityLevel: fields.visibilityLevel,
    aiIndexEnabled: fields.aiIndexEnabled,
    indexBuildMode: fields.indexBuildMode,
    purgeVectorPayload: fields.purgeVectorPayload,
  }
}

function applyKnowledgeSnapshot(doc: KnowledgeDocumentIndex | null) {
  if (!doc) {
    fields.visibilityLevel = undefined
    fields.aiIndexEnabled = undefined
    fields.indexBuildMode = undefined
    fields.purgeVectorPayload = undefined
    return
  }
  fields.visibilityLevel = visibilityLevelToCode(doc.visibilityLevel)
  fields.aiIndexEnabled = doc.aiIndexEnabled
  fields.indexBuildMode = buildModeToCode(doc.indexBuildMode)
  // 清理历史向量为单次操作开关，每次打开默认关闭，避免改标题时误触清理。
  fields.purgeVectorPayload = false
}

function accept() {
  const post = session.value?.post.value
  if (!post) {
    return
  }
  Object.assign(fields, {
    title: post.title ?? '',
    slug: post.slug ?? '',
    summary: post.summary,
    tagIds: post.tags.map((tag) => tag.id),
    allowDownload: post.allowDownload,
  })
  applyKnowledgeSnapshot(knowledgeDoc.value)
  baseline.value = snapshotFields()
}

async function fetchKnowledge(documentId: number) {
  knowledgeError.value = ''
  try {
    const doc = await knowledgeApi.document(documentId)
    if (disposed) {
      return
    }
    knowledgeDoc.value = doc
  } catch (cause) {
    if (!disposed) {
      knowledgeDoc.value = null
      knowledgeError.value = cause instanceof Error ? cause.message : '知识索引状态读取失败。'
    }
  }
}

async function retryKnowledge() {
  const documentId = session.value?.post.value?.documentId
  if (!documentId || pending.value) {
    return
  }
  await fetchKnowledge(documentId)
  if (disposed || !knowledgeDoc.value) {
    return
  }
  applyKnowledgeSnapshot(knowledgeDoc.value)
  if (baseline.value) {
    baseline.value = {
      ...baseline.value,
      visibilityLevel: fields.visibilityLevel,
      aiIndexEnabled: fields.aiIndexEnabled,
      indexBuildMode: fields.indexBuildMode,
      purgeVectorPayload: fields.purgeVectorPayload,
    }
  }
}

async function load() {
  loading.value = true
  error.value = ''
  knowledgeDoc.value = null
  knowledgeError.value = ''
  try {
    const [post, directory] = await Promise.all([api.get(props.articleId), api.tags()])
    if (disposed) {
      return
    }
    if (
      typeof post.documentId === 'number' &&
      Number.isSafeInteger(post.documentId) &&
      post.documentId > 0
    ) {
      await fetchKnowledge(post.documentId)
      if (disposed) {
        return
      }
    }
    session.value = markRaw(createBlogPersistence(api, post, accept))
    tags.value = [...new Map([...post.tags, ...directory].map((tag) => [tag.id, tag])).values()]
    accept()
  } catch (cause) {
    if (!disposed) {
      error.value = cause instanceof Error ? cause.message : '文章属性读取失败。'
    }
  } finally {
    if (!disposed) {
      loading.value = false
    }
  }
}

async function reload() {
  if (await requestLeave()) {
    await load()
  }
}

async function close() {
  if (await requestLeave()) {
    emit('close')
  }
}

function buildSubmissionPayload(): CanvasMetadata {
  return {
    ...buildBlogPropertiesSubmission(fields, baseline.value, knowledgeDoc.value !== null, {
      documentStatus: knowledgeDoc.value?.status ?? null,
      indexStatus: knowledgeDoc.value?.indexStatus ?? null,
    }),
    remoteRightsConfirmed: fields.remoteRightsConfirmed,
  }
}

async function save() {
  if (!session.value || pending.value || !dirty.value) {
    return
  }
  error.value = ''
  try {
    await session.value.saveProperties(buildSubmissionPayload())
    if (disposed) {
      return
    }
    feedback.success('文章属性已保存，正文未修改。')
    emit('saved')
    emit('close')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '属性未保存，请重试。'
  }
}

onMounted(load)
onBeforeUnmount(() => {
  disposed = true
})
</script>

<template>
  <UModal
    :open="true"
    title="文章属性"
    description="属性单独保存，不修改文章正文。"
    :dismissible="!saving"
    :close="!saving"
    :ui="{ content: 'sm:max-w-3xl', body: 'max-h-[75dvh] overflow-y-auto', footer: 'justify-end' }"
    @update:open="!$event && close()"
  >
    <template #body>
      <div v-if="loading" role="status" aria-label="正在读取文章属性" class="space-y-5">
        <USkeleton v-for="i in 4" :key="i" class="h-16 w-full" />
      </div>
      <template v-else>
        <UAlert
          v-if="error"
          color="error"
          title="文章属性未保存"
          :description="error"
          class="mb-5"
        />
        <UForm
          v-if="session"
          id="blog-list-properties"
          :state="fields"
          :validate="(state) => validateBlogProperties(state, baseline?.slug ?? '')"
          @submit="save"
        >
          <BlogPropertiesFields
            :model-value="fields"
            :tags="tags"
            :slug-locked="session.post.value?.hasPublished"
            :disabled="pending"
            :knowledge-enabled="knowledgeEnabled"
            :knowledge-error="knowledgeError"
            :knowledge-index-status="knowledgeDoc?.indexStatus ?? null"
            :knowledge-document-status="knowledgeDoc?.status ?? null"
            :baseline-visibility-level="baseline?.visibilityLevel"
            :baseline-ai-index-enabled="baseline?.aiIndexEnabled"
            @update:model-value="Object.assign(fields, $event)"
            @retry-knowledge="retryKnowledge"
          />
        </UForm>
        <UButton v-else color="neutral" variant="outline" @click="load">重新读取</UButton>
      </template>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="saving" @click="close">取消</UButton>
      <UButton v-if="session?.conflicted.value" color="neutral" variant="outline" @click="reload">
        重新读取
      </UButton>
      <UButton
        type="submit"
        form="blog-list-properties"
        :disabled="pending || !dirty || session?.conflicted.value"
        :loading="saving"
      >
        保存属性
      </UButton>
    </template>
  </UModal>
  <AdminDiscardChanges :open="leaveOpen" @decision="decideLeave" />
</template>
