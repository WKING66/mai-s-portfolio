<script setup lang="ts">
import { getSafeSiteOrigin } from '#shared/utils/seo'
import { BLOG_RESOURCES, classifyBlogLink, resolveBlogResource } from '../../utils/blog/resources'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ href?: string; title?: string }>()
const resources = inject(BLOG_RESOURCES, ref([]))
const configured = getSafeSiteOrigin(useRuntimeConfig().public.siteUrl)
const origin = useState(
  'blog-link-origin',
  () => configured || (import.meta.server ? useRequestURL().origin : window.location.origin),
)
const destination = computed(() => {
  const href = resolveBlogResource(props.href, resources.value)
  // 已投影的附件是下载入口，普通站内链接仍禁止 API 路径。
  if (
    href &&
    (/^\/api\/v1\/media\/public\/\d+\/[a-f0-9]{32}$/.test(href) ||
      resources.value.some((item) => item.resourceUrl === href))
  ) {
    return { href, hostname: undefined }
  }
  return classifyBlogLink(href, origin.value)
})
const open = ref(false)
const target = ref({ href: '', hostname: '' })
const toast = useToast()
function confirmExternal(event: MouseEvent) {
  const link = destination.value
  if (!link?.hostname || event.button > 1) {
    return
  }
  event.preventDefault()
  target.value = { href: link.href, hostname: link.hostname }
  open.value = true
}
async function copyLink() {
  try {
    await navigator.clipboard.writeText(target.value.href)
    toast.add({ title: '链接已复制', color: 'success' })
  } catch {
    toast.add({ title: '请手动选择并复制链接', color: 'warning' })
  }
}
</script>
<template>
  <a
    v-if="destination"
    class="text-primary border-b border-transparent font-medium outline-primary/25 transition-colors hover:border-primary focus-visible:rounded-xs focus-visible:outline-3"
    :href="destination.href"
    :title="title"
    rel="noopener noreferrer"
    @click="confirmExternal"
    @auxclick="confirmExternal"
    ><slot
  /></a>
  <span v-else class="text-muted"
    ><slot /><span class="ml-1 text-xs">（链接或资源不可用）</span></span
  >
  <UModal
    v-if="destination?.hostname"
    v-model:open="open"
    title="即将访问外部网站"
    description="请核对目标域名和完整地址后再继续。"
  >
    <template #body>
      <p class="break-all font-semibold text-highlighted">{{ target.hostname }}</p>
      <p
        class="my-3 max-h-40 overflow-auto break-all rounded-md bg-elevated p-3 text-sm text-muted select-all"
      >
        {{ target.href }}
      </p>
      <UButton variant="ghost" color="neutral" icon="i-lucide-copy" @click="copyLink"
        >复制链接</UButton
      >
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap justify-end gap-2">
        <UButton color="neutral" variant="outline" @click="open = false">取消</UButton>
        <UButton
          :to="target.href"
          target="_blank"
          rel="noopener noreferrer"
          external
          @click="open = false"
          >继续访问</UButton
        >
      </div>
    </template>
  </UModal>
</template>
