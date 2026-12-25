<script setup lang="ts">
import { PREVIEW_TARGET, classifyTarget } from '../../utils/blog/resources'
import { getSafeSiteOrigin } from '#shared/utils/seo'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ href?: string; title?: string }>()
const preview = inject(PREVIEW_TARGET, null)
const origin = getSafeSiteOrigin(useRuntimeConfig().public.siteUrl)
const target = computed(() => {
  const href = preview ? preview(props.href ?? '', false) : props.href
  if (preview && href?.startsWith('/api/v1/media/private/')) {
    return { kind: 'direct' as const, href }
  }
  return classifyTarget(href, origin)
})
const dialog = ref<HTMLDialogElement>()
const selected =
  shallowRef<Extract<NonNullable<ReturnType<typeof classifyTarget>>, { kind: 'external' }>>()
const copyFeedback = ref('')
let trigger: HTMLAnchorElement | null = null

async function activate(event: MouseEvent) {
  if (target.value?.kind !== 'external' || event.button > 1) {
    return
  }
  event.preventDefault()
  trigger = event.currentTarget as HTMLAnchorElement
  selected.value = target.value
  copyFeedback.value = ''
  // 分章 SSR 不生成弹窗，激活后等待 Teleport 挂载再调用原生焦点管理。
  await nextTick()
  dialog.value?.showModal()
}

function closed() {
  selected.value = undefined
  trigger?.focus()
  trigger = null
}

async function copy() {
  if (!selected.value) {
    return
  }
  try {
    await navigator.clipboard.writeText(selected.value.href)
    copyFeedback.value = '已复制'
  } catch {
    copyFeedback.value = '复制失败，请手动复制地址'
  }
}
</script>
<template>
  <a
    v-if="target"
    :href="target.href"
    :title="title"
    rel="noopener noreferrer"
    @click="activate"
    @auxclick="activate"
    ><slot
  /></a>
  <span v-else class="text-muted"><slot />（链接或资源不可用）</span>
  <Teleport v-if="selected" to="body">
    <dialog
      ref="dialog"
      class="m-auto max-w-sm rounded-xl bg-default p-6 text-default shadow-xl backdrop:bg-black/40"
      aria-label="确认离开本站"
      @close="closed"
    >
      <form method="dialog" class="space-y-4">
        <strong>即将访问 {{ selected?.hostname }}</strong>
        <p class="break-all text-sm">{{ selected?.href }}</p>
        <p role="status">{{ copyFeedback }}</p>
        <div class="flex justify-end gap-4">
          <button autofocus>取消</button>
          <button type="button" @click="copy">复制地址</button>
          <a
            :href="selected?.href"
            target="_blank"
            rel="noopener noreferrer"
            @click="dialog?.close()"
            >继续访问</a
          >
        </div>
      </form>
    </dialog>
  </Teleport>
</template>
