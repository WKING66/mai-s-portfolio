<script setup lang="ts">
import { BLOG_RESOURCES, classifyBlogLink, parseBlogUrl } from '../../utils/blog/resources'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ href?: string; title?: string }>()
const resources = inject(BLOG_RESOURCES, ref([]))
const config = useRuntimeConfig()
// 复用首屏判断，避免水合时站内链接变成外链。
const origin = useState(
  'blog-link-origin',
  () =>
    parseBlogUrl(config.public.siteUrl)?.origin ??
    (typeof window === 'undefined' ? useRequestURL().origin : window.location.origin),
)
const link = computed(() => classifyBlogLink(props.href, resources.value, origin.value))
const open = ref(false)
const feedback = useFeedback()

async function copyLink(href: string) {
  try {
    await navigator.clipboard.writeText(href)
    feedback.success('链接已复制')
  } catch {
    feedback.error('复制失败，请手动复制链接。')
  }
}

function proceed(href: string) {
  window.open(href, '_blank', 'noopener,noreferrer')
  open.value = false
}
</script>

<template>
  <template v-if="link?.hostname">
    <a
      :href="link.href"
      :title="title"
      class="font-medium text-primary hover:underline"
      rel="noopener noreferrer"
      @click.prevent="open = true"
      ><slot /><UIcon name="i-lucide-external-link" class="ml-1 inline-block size-3 align-baseline"
    /></a>
    <UModal
      v-if="open"
      v-model:open="open"
      title="即将离开本站，前往外部链接"
      description="该链接指向站外公网地址，请确认目标域名安全后再继续访问。"
      :ui="{ footer: 'flex-wrap justify-end gap-2' }"
    >
      <template #body>
        <div class="flex items-center gap-2 rounded-xl border border-accented bg-muted/60 p-3">
          <UIcon name="i-lucide-link" class="size-4 shrink-0 text-muted" />
          <p class="min-w-0 text-sm break-all text-highlighted select-all">{{ link.href }}</p>
          <UButton
            icon="i-lucide-copy"
            aria-label="复制链接"
            title="复制链接"
            class="shrink-0"
            color="neutral"
            variant="outline"
            @click="copyLink(link.href)"
          />
        </div>
      </template>
      <template #footer>
        <UButton size="sm" color="neutral" variant="outline" @click="open = false">取消</UButton>
        <UButton size="sm" @click="proceed(link.href)">继续前往</UButton>
      </template>
    </UModal>
  </template>
  <!-- 授权资源由浏览器直接请求，避免站内路由把下载 API 当成页面。 -->
  <a
    v-else-if="link?.download"
    :href="link.href"
    :title="title"
    download
    class="font-medium text-primary hover:underline"
    rel="noopener noreferrer"
    ><slot
  /></a>
  <ProseA v-else-if="link" :href="link.href" :title="title" rel="noopener noreferrer"
    ><slot
  /></ProseA>
  <span v-else class="text-muted"
    ><slot /><span class="ml-1 text-xs">（链接或资源不可用）</span></span
  >
</template>
