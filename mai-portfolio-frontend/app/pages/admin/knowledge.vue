<script setup lang="ts">
import { ref, useTemplateRef } from 'vue'
import { AUTH_ACCESS } from '../../constants/auth'
import type { KnowledgeWorkspaceSection } from '../../composables/useAdminKnowledge'

definePageMeta({ auth: AUTH_ACCESS.OWNER })
useSeoMeta({ title: '知识与索引', robots: 'noindex,nofollow' })

const workspace = useTemplateRef('workspace')
const activeSection = ref<KnowledgeWorkspaceSection>('overview')
const refreshing = ref(false)

async function handleRefresh() {
  if (refreshing.value || !workspace.value) {
    return
  }
  refreshing.value = true
  try {
    await workspace.value.refreshAll()
  } finally {
    refreshing.value = false
  }
}

function jumpTo(section: KnowledgeWorkspaceSection) {
  activeSection.value = section
  workspace.value?.scrollToSection(section)
}
</script>

<template>
  <AdminShell
    contained
    title="知识与索引"
    description="查看站内知识入库状态、执行同步队列对账与补录，并管理每篇文档的可见等级与索引。"
  >
    <template #actions>
      <div
        class="inline-flex items-center gap-1 rounded-lg border border-default bg-elevated/60 p-1"
        role="tablist"
        aria-label="页面分区切换"
      >
        <UButton
          role="tab"
          size="xs"
          :color="activeSection === 'overview' ? 'primary' : 'neutral'"
          :variant="activeSection === 'overview' ? 'soft' : 'ghost'"
          :aria-selected="activeSection === 'overview'"
          @click="jumpTo('overview')"
        >
          索引总览
        </UButton>
        <UButton
          role="tab"
          size="xs"
          :color="activeSection === 'list' ? 'primary' : 'neutral'"
          :variant="activeSection === 'list' ? 'soft' : 'ghost'"
          :aria-selected="activeSection === 'list'"
          @click="jumpTo('list')"
        >
          文档索引列表
        </UButton>
      </div>
      <UButton
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-refresh-cw"
        :loading="refreshing"
        :disabled="refreshing"
        @click="handleRefresh"
      >
        刷新全部
      </UButton>
    </template>

    <AdminKnowledgeWorkspace ref="workspace" @section-change="activeSection = $event" />
  </AdminShell>
</template>
