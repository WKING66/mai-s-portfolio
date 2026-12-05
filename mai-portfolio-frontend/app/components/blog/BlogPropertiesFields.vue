<script setup lang="ts">
import { computed } from 'vue'
import type { BlogTag } from '../../api/blogs'
import type {
  KnowledgeBuildModeCode,
  KnowledgeDocumentStatus,
  KnowledgeIndexStatus,
  KnowledgeVisibilityCode,
} from '../../api/knowledgeAdmin'
import type { BlogProperties } from '../../utils/blog/properties'
import { BLOG_INPUT_LIMITS } from '../../constants/blogs'
import {
  canPurgeOnPropertiesSave,
  describeBlogKnowledgeEffect,
  KNOWLEDGE_BUILD_MODE_OPTIONS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_VISIBILITY_OPTIONS,
  visibilityOptionByCode,
} from '../../utils/knowledge/presentation'

/**
 * 文章属性表单字段，兼顾管理列表弹窗与编辑器设置。
 * 仅在传入知识策略上下文时展示 AI 检索与可见等级区域，不破坏尚未建档的草稿编辑。
 */
const fields = defineModel<BlogProperties>({ required: true })

const props = defineProps<{
  tags: BlogTag[]
  slugLocked?: boolean
  disabled?: boolean
  knowledgeEnabled?: boolean
  knowledgeError?: string
  knowledgeIndexStatus?: KnowledgeIndexStatus | null
  knowledgeDocumentStatus?: KnowledgeDocumentStatus | null
  baselineVisibilityLevel?: KnowledgeVisibilityCode
  baselineAiIndexEnabled?: boolean
}>()

defineEmits<{
  retryKnowledge: []
}>()

const hasKnowledgeFields = computed(
  () =>
    Boolean(props.knowledgeEnabled) &&
    fields.value.visibilityLevel !== undefined &&
    fields.value.aiIndexEnabled !== undefined &&
    fields.value.indexBuildMode !== undefined,
)

const currentVisibility = computed(() => visibilityOptionByCode(fields.value.visibilityLevel ?? 1))

const currentIndexMeta = computed(() =>
  props.knowledgeIndexStatus ? KNOWLEDGE_INDEX_STATUS_META[props.knowledgeIndexStatus] : null,
)

const isL3Selected = computed(() => fields.value.visibilityLevel === 3)

const effectSummary = computed(() =>
  describeBlogKnowledgeEffect({
    visibilityLevel: fields.value.visibilityLevel ?? 1,
    aiIndexEnabled: fields.value.aiIndexEnabled ?? true,
    indexBuildMode: fields.value.indexBuildMode ?? 1,
    purgeVectorPayload: fields.value.purgeVectorPayload ?? false,
    documentStatus: props.knowledgeDocumentStatus ?? undefined,
    indexStatus: props.knowledgeIndexStatus ?? undefined,
    baselineVisibilityLevel: props.baselineVisibilityLevel,
    baselineAiIndexEnabled: props.baselineAiIndexEnabled,
  }),
)

const buildModeUnavailableHint = computed(() => {
  if (props.knowledgeDocumentStatus === 'UNPUBLISHED') {
    return '草稿保存不会触发索引构建，也无需提前指定时机；请在发布草稿时选择立即或离峰更新。'
  }
  if (props.knowledgeDocumentStatus === 'OFFLINE') {
    return '文章处于已下架状态，本次保存不会触发构建；请在恢复上架时选择构建时机。'
  }
  if (isL3Selected.value || fields.value.aiIndexEnabled === false) {
    return '当前配置不会进入 AI 索引，无需选择构建时机。'
  }
  return '当前文章已完成或正在执行同步；仅调整标题、摘要或标签时不会重新登记构建任务。'
})

const purgeSwitchDescription = computed(() => {
  if (props.knowledgeDocumentStatus === 'OFFLINE') {
    return '文章当前已下架，勾选并保存后将立即把撤回任务升级为彻底清理历史向量。'
  }
  if (effectSummary.value.canPurge) {
    return '仅作用于本次保存；勾选后将通过同步队列彻底删除历史索引向量。'
  }
  if (props.knowledgeDocumentStatus === 'UNPUBLISHED') {
    return '尚未发布的草稿暂无线上索引向量，无需清理。'
  }
  return '仅在文章已下架、关闭 AI 检索或设为 L3 时可触发彻底清理。'
})

function updatePolicy(patch: Partial<BlogProperties>) {
  const next: BlogProperties = { ...fields.value, ...patch }
  const canStillPurge = canPurgeOnPropertiesSave({
    visibilityLevel: next.visibilityLevel,
    aiIndexEnabled: next.aiIndexEnabled,
    documentStatus: props.knowledgeDocumentStatus,
    indexStatus: props.knowledgeIndexStatus,
    baselineVisibilityLevel: props.baselineVisibilityLevel,
    baselineAiIndexEnabled: props.baselineAiIndexEnabled,
  })
  if (!canStillPurge && next.purgeVectorPayload) {
    next.purgeVectorPayload = false
  }
  fields.value = next
}

function selectVisibility(code: KnowledgeVisibilityCode) {
  if (props.disabled) {
    return
  }
  updatePolicy({ visibilityLevel: code })
}

function selectBuildMode(code: KnowledgeBuildModeCode) {
  if (props.disabled || !effectSummary.value.canScheduleBuildMode) {
    return
  }
  fields.value = { ...fields.value, indexBuildMode: code }
}

function visibilityCardClass(code: KnowledgeVisibilityCode): string {
  if (fields.value.visibilityLevel !== code) {
    return 'border-default bg-default hover:border-primary/50'
  }
  if (code === 3) {
    return 'border-error bg-error/10'
  }
  return 'border-primary bg-primary/10'
}
</script>

<template>
  <fieldset :disabled="disabled" class="grid gap-5">
    <div class="grid gap-4 sm:grid-cols-2">
      <UFormField
        name="title"
        label="文章标题"
        :hint="fields.title.length + '/' + BLOG_INPUT_LIMITS.title"
      >
        <UInput
          :model-value="fields.title"
          :maxlength="BLOG_INPUT_LIMITS.title"
          class="w-full"
          @update:model-value="fields = { ...fields, title: $event }"
        />
      </UFormField>
      <UFormField
        name="slug"
        label="文章地址"
        :help="
          slugLocked
            ? '文章已有正式版本，地址不可修改。'
            : '使用小写字母、数字和短横线，不随标题自动改变。'
        "
      >
        <UInput
          :model-value="fields.slug"
          :readonly="slugLocked"
          :maxlength="BLOG_INPUT_LIMITS.slug"
          class="w-full"
          @update:model-value="fields = { ...fields, slug: $event }"
        />
      </UFormField>
    </div>

    <UFormField
      name="summary"
      label="文章摘要"
      :hint="fields.summary.length + '/' + BLOG_INPUT_LIMITS.summary"
    >
      <UTextarea
        :model-value="fields.summary"
        :maxlength="BLOG_INPUT_LIMITS.summary"
        :rows="3"
        class="w-full"
        @update:model-value="fields = { ...fields, summary: $event }"
      />
    </UFormField>

    <div class="grid gap-4 sm:grid-cols-2 sm:items-end">
      <UFormField name="tagIds" label="文章标签">
        <USelectMenu
          :model-value="fields.tagIds"
          multiple
          value-key="value"
          :items="tags.map((tag) => ({ label: tag.name, value: tag.id }))"
          class="w-full"
          placeholder="选择已有标签"
          :search-input="{ placeholder: '搜索标签…' }"
          @update:model-value="fields = { ...fields, tagIds: $event }"
        />
      </UFormField>
      <div class="rounded-lg border border-default bg-elevated/40 px-3.5 py-2.5">
        <USwitch
          :model-value="fields.allowDownload"
          label="允许下载原稿"
          description="保存属性后生效。"
          @update:model-value="fields = { ...fields, allowDownload: $event }"
        />
      </div>
    </div>

    <section
      v-if="knowledgeEnabled"
      aria-label="AI 知识库与引用策略"
      class="space-y-4 rounded-xl border border-primary/25 bg-elevated/40 p-4"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold text-highlighted">AI 知识库与引用策略</h3>
          <p class="mt-0.5 text-xs text-muted">
            控制本文是否供站内 AI 向导参考，以及回答底部是否展示来源入口。
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <UBadge v-if="currentIndexMeta" :color="currentIndexMeta.color" variant="subtle">
            当前索引：{{ currentIndexMeta.label }}
          </UBadge>
          <UBadge v-if="hasKnowledgeFields" :color="currentVisibility.color" variant="subtle">
            {{ currentVisibility.shortLabel }}
          </UBadge>
        </div>
      </div>

      <UAlert
        v-if="knowledgeError"
        color="warning"
        variant="subtle"
        title="暂未读取到当前知识索引配置"
        :description="knowledgeError + ' 仍可正常保存文章基础属性，或重新读取知识策略。'"
      >
        <template #actions>
          <UButton
            type="button"
            color="warning"
            variant="outline"
            size="xs"
            @click="$emit('retryKnowledge')"
          >
            重新读取
          </UButton>
        </template>
      </UAlert>

      <template v-else-if="hasKnowledgeFields">
        <div class="space-y-2">
          <span class="block text-xs font-medium text-highlighted">公开与 AI 可见等级</span>
          <div class="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="公开与 AI 可见等级">
            <button
              v-for="option in KNOWLEDGE_VISIBILITY_OPTIONS"
              :key="option.code"
              type="button"
              role="radio"
              :aria-checked="fields.visibilityLevel === option.code"
              :disabled="disabled"
              class="flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors"
              :class="visibilityCardClass(option.code)"
              @click="selectVisibility(option.code)"
            >
              <span class="flex items-center justify-between gap-2 text-xs font-semibold">
                <span class="text-highlighted">{{ option.label }}</span>
                <UBadge :color="option.color" variant="subtle" size="sm">
                  {{ option.tag }}
                </UBadge>
              </span>
              <span class="text-xs leading-5 text-muted">{{ option.description }}</span>
            </button>
          </div>
        </div>

        <div class="rounded-lg border border-default bg-default px-3.5 py-2.5">
          <USwitch
            :model-value="fields.aiIndexEnabled ?? true"
            label="允许 AI 检索本文"
            :description="
              isL3Selected
                ? '当前为 L3（禁止进 AI），检索不会生效；保留此开关便于日后切回 L1 或 L2。'
                : '开启后将本文纳入站内知识索引。'
            "
            @update:model-value="updatePolicy({ aiIndexEnabled: $event })"
          />
        </div>

        <div v-if="effectSummary.canScheduleBuildMode" class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium text-highlighted">本次索引更新时机</span>
            <span class="text-xs text-muted">仅对本次登记或未领取的同步任务生效</span>
          </div>
          <div class="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="本次索引更新时机">
            <button
              v-for="option in KNOWLEDGE_BUILD_MODE_OPTIONS"
              :key="option.code"
              type="button"
              role="radio"
              :aria-checked="fields.indexBuildMode === option.code"
              :disabled="disabled"
              class="flex flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors"
              :class="
                fields.indexBuildMode === option.code
                  ? 'border-primary bg-primary/10'
                  : 'border-default bg-default hover:border-primary/50'
              "
              @click="selectBuildMode(option.code)"
            >
              <span class="text-xs font-semibold text-highlighted">{{ option.label }}</span>
              <span class="text-xs leading-5 text-muted">{{ option.description }}</span>
            </button>
          </div>
        </div>
        <p
          v-else
          class="rounded-lg border border-dashed border-default bg-default/70 px-3 py-2 text-xs text-muted"
        >
          {{ buildModeUnavailableHint }}
        </p>

        <div
          class="rounded-lg border px-3.5 py-2.5 transition-colors"
          :class="
            effectSummary.canPurge && fields.purgeVectorPayload
              ? 'border-error/55 bg-error/5'
              : 'border-default bg-default'
          "
        >
          <USwitch
            :model-value="Boolean(effectSummary.canPurge && fields.purgeVectorPayload)"
            :disabled="disabled || !effectSummary.canPurge"
            color="error"
            label="本次保存时彻底清理已有向量"
            :description="purgeSwitchDescription"
            @update:model-value="fields = { ...fields, purgeVectorPayload: $event }"
          />
        </div>

        <div class="space-y-2 rounded-lg border border-default bg-default p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-semibold text-highlighted">保存后生效预期</span>
            <UBadge :color="effectSummary.actionColor" variant="subtle" size="sm">
              {{ effectSummary.actionLabel }}
            </UBadge>
          </div>
          <div class="grid gap-2 sm:grid-cols-3">
            <div class="rounded-md border border-default bg-elevated/50 px-2.5 py-2">
              <span class="block text-[11px] text-muted">来源展示</span>
              <span class="text-xs text-highlighted">{{ effectSummary.citationText }}</span>
            </div>
            <div class="rounded-md border border-default bg-elevated/50 px-2.5 py-2">
              <span class="block text-[11px] text-muted">同步时机</span>
              <span class="text-xs text-highlighted">{{ effectSummary.scheduleText }}</span>
            </div>
            <div class="rounded-md border border-default bg-elevated/50 px-2.5 py-2">
              <span class="block text-[11px] text-muted">清理策略</span>
              <span class="text-xs text-highlighted">{{ effectSummary.cleanupText }}</span>
            </div>
          </div>
        </div>
      </template>
    </section>
  </fieldset>
</template>
