<script setup lang="ts">
import { computed } from 'vue'
import type { KnowledgeDocumentIndex } from '../../api/knowledgeAdmin'
import type { KnowledgeBlogAction } from '../../composables/useAdminKnowledge'
import { ADMIN_PATHS } from '../../constants/admin'
import { blogDeletionBlocker } from '../../utils/blog/lifecycle'

/**
 * 文档索引管理列表单行操作组：供桌面表格与移动端卡片共用，
 * 聚合索引失败重试与博客文章完整生命周期操作（编辑、属性、发布草稿、恢复上架、下架、删除）。
 */
const props = defineProps<{
  doc: KnowledgeDocumentIndex
  pending: boolean
  retrying: boolean
  transitionBlog: (doc: KnowledgeDocumentIndex, action: KnowledgeBlogAction) => Promise<boolean>
  removeBlog: (doc: KnowledgeDocumentIndex) => Promise<boolean>
}>()

const emit = defineEmits<{
  retry: [doc: KnowledgeDocumentIndex]
  openProperties: [blogId: number]
}>()

const docLabel = computed(() => props.doc.title || '未命名文档')
const canRestore = computed(() => props.doc.status === 'OFFLINE' && Boolean(props.doc.hasPublished))
const canRetry = computed(() => ['RETRYING', 'FAILED'].includes(props.doc.indexStatus))
const deletionBlocker = computed(() => blogDeletionBlocker(props.doc))
function targetKeyOf(doc: KnowledgeDocumentIndex): string {
  return `${doc.id}:${doc.blogId ?? 'none'}:${doc.revision}`
}

/** 绑定当前行文档身份与修订号，列表刷新或修订变化时自动关闭陈旧确认弹层。 */
const confirmTargetKey = computed(() => targetKeyOf(props.doc))

/**
 * 固化当前确认目标的文档快照与修订键；执行前再次校验当前行未发生身份或修订漂移，
 * 避免陈旧确认回调误作用到新修订或其他文档。
 */
function createGuardedAction(
  expectedDoc: KnowledgeDocumentIndex,
  run: (doc: KnowledgeDocumentIndex) => Promise<boolean>,
): () => Promise<boolean> {
  const expectedKey = targetKeyOf(expectedDoc)
  return () => {
    if (targetKeyOf(props.doc) !== expectedKey) {
      return Promise.resolve(false)
    }
    return run(expectedDoc)
  }
}

const publishDraftAction = computed(() =>
  createGuardedAction(props.doc, (doc) => props.transitionBlog(doc, 'publish')),
)
const restoreBlogAction = computed(() =>
  createGuardedAction(props.doc, (doc) => props.transitionBlog(doc, 'restore')),
)
const unpublishBlogAction = computed(() =>
  createGuardedAction(props.doc, (doc) => props.transitionBlog(doc, 'unpublish')),
)
const removeBlogAction = computed(() =>
  createGuardedAction(props.doc, (doc) => props.removeBlog(doc)),
)
</script>

<template>
  <div class="admin-row-actions">
    <UButton
      v-if="canRetry"
      color="warning"
      variant="soft"
      size="sm"
      icon="i-lucide-rotate-cw"
      class="justify-center"
      :aria-label="`重试：${docLabel}`"
      :loading="retrying"
      :disabled="pending || retrying"
      @click="emit('retry', doc)"
    >
      重试
    </UButton>
    <template v-if="doc.blogId !== null">
      <UButton
        :to="`${ADMIN_PATHS.blogs}/${doc.blogId}`"
        color="neutral"
        variant="outline"
        size="sm"
        class="justify-center"
        :aria-label="`编辑正文：${docLabel}`"
        :disabled="pending"
      >
        编辑正文
      </UButton>
      <UButton
        color="neutral"
        variant="outline"
        size="sm"
        class="justify-center"
        :aria-label="`属性：${docLabel}`"
        :disabled="pending"
        @click="emit('openProperties', doc.blogId)"
      >
        属性
      </UButton>
      <UiConfirmAction
        v-if="doc.hasDraft"
        label="发布草稿"
        title="发布已保存草稿？"
        description="将已保存的草稿作为公开正文，请确认内容和资源已经准备完成。"
        :reset-key="confirmTargetKey"
        :pending="pending"
        :action="publishDraftAction"
      />
      <UiConfirmAction
        v-if="canRestore"
        label="上架"
        title="恢复上架文章？"
        description="恢复最近一次正式发布的公开正文并重新开放访问；若仍有工作草稿，草稿修改不会被发布。"
        :reset-key="confirmTargetKey"
        :pending="pending"
        :action="restoreBlogAction"
      />
      <UiConfirmAction
        v-if="doc.status === 'PUBLISHED'"
        label="下架"
        title="下架文章？"
        description="关闭公开入口并撤回 AI 检索授权，保留正式正文和工作草稿。"
        :reset-key="confirmTargetKey"
        :pending="pending"
        :action="unpublishBlogAction"
      />
      <UiConfirmAction
        label="删除"
        icon="i-lucide-trash-2"
        destructive
        :title="`删除文章「${docLabel}」？`"
        description="将永久删除整篇文章及草稿和关联关系，无法恢复；共享图片与附件文件会保留。"
        :reset-key="confirmTargetKey"
        :pending="pending"
        :disabled="Boolean(deletionBlocker)"
        :disabled-reason="deletionBlocker"
        :action="removeBlogAction"
      />
    </template>
    <span v-else-if="!canRetry" class="text-xs text-muted"> 非博客文档 </span>
  </div>
</template>
