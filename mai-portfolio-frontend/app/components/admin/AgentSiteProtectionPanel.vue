<script setup lang="ts">
import AgentProtectionEditor from './AgentProtectionEditor.vue'
import AgentSiteSettings from './AgentSiteSettings.vue'

const siteSettings = useTemplateRef('siteSettings')
const protectionEditor = useTemplateRef('protectionEditor')

const dirty = computed(() => Boolean(siteSettings.value?.dirty || protectionEditor.value?.dirty))
const pending = computed(() =>
  Boolean(siteSettings.value?.pending || protectionEditor.value?.pending),
)
const canSave = computed(() => Boolean(siteSettings.value?.dirty && !protectionEditor.value?.dirty))

function discardChanges() {
  siteSettings.value?.discardChanges()
}

async function saveChanges(): Promise<boolean> {
  if (siteSettings.value?.dirty) {
    return siteSettings.value.saveChanges()
  }
  return !dirty.value
}

defineExpose({ dirty, pending, canSave, discardChanges, saveChanges })
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="站点设置与保护规则">
    <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-6">
      <div class="mx-auto max-w-6xl space-y-6 pb-4">
        <!-- 分区一：站点总开关与限额（独立乐观锁保存） -->
        <AgentSiteSettings ref="siteSettings" />

        <!-- 分区二：系统模板、拦截词与 FAQ 保护规则（即时保存与弹窗编辑） -->
        <div class="space-y-3">
          <div class="px-0.5">
            <h2 class="text-base font-semibold text-highlighted">保护规则与快答</h2>
            <p class="mt-1 text-sm text-muted">
              管理拒答/离线系统文案、命中拦截词与静态 FAQ 快答，单条增删改即时生效。
            </p>
          </div>
          <AgentProtectionEditor ref="protectionEditor" />
        </div>
      </div>
    </div>
  </section>
</template>
