<script setup lang="ts">
import { PREVIEW_TARGET, classifyTarget, resolveSiteOrigin } from '../../utils/blog/resources'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ href?: string; title?: string }>()
const preview = inject(PREVIEW_TARGET, null)
const titleId = useId()
const descriptionId = useId()

function readRuntimeOrigin(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin
  }
  try {
    return typeof useRequestURL === 'function' ? useRequestURL().origin : ''
  } catch {
    return ''
  }
}

// 4A 策略：优先采用 NUXT_PUBLIC_SITE_URL；未配置时通过 Nuxt useState 固化 SSR 解析 origin，
// 确保首屏 SSR 与客户端水合消费同一来源且消除反代跨协议/改写主机分歧，同时兼顾纯客户端跳转与测试注入。
const configuredOrigin = resolveSiteOrigin(useRuntimeConfig().public.siteUrl)

function resolveLinkOrigin(): { origin: string; trustedOrigin: boolean } {
  if (configuredOrigin) {
    return { origin: configuredOrigin, trustedOrigin: true }
  }
  if (typeof useState === 'function') {
    const sharedOrigin = useState('blog-site-origin', () => resolveSiteOrigin(readRuntimeOrigin()))
    return { origin: resolveSiteOrigin(sharedOrigin.value), trustedOrigin: false }
  }
  return { origin: resolveSiteOrigin(readRuntimeOrigin()), trustedOrigin: false }
}

const { origin, trustedOrigin } = resolveLinkOrigin()

const target = computed(() => {
  const href = preview ? preview(props.href ?? '', false) : props.href
  if (preview && href?.startsWith('/api/v1/media/private/')) {
    return { kind: 'direct' as const, href }
  }
  return classifyTarget(href, origin, { trustedOrigin })
})

const dialog = ref<HTMLDialogElement>()
const selected =
  shallowRef<Extract<NonNullable<ReturnType<typeof classifyTarget>>, { kind: 'external' }>>()
const copyFeedback = ref('')
const copied = computed(() => copyFeedback.value === '已复制')
const copyFailed = computed(() => Boolean(copyFeedback.value) && !copied.value)
const destinationScheme = computed(() =>
  selected.value?.origin.startsWith('https:') ? 'HTTPS' : 'HTTP',
)
let trigger: HTMLAnchorElement | null = null
let pressedOutside = false
let copySession = 0

function supportsClosedBy(): boolean {
  return typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype
}

function isOutsideDialog(event: PointerEvent, element: HTMLDialogElement): boolean {
  const rect = element.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

function onDialogPointerDown(event: PointerEvent) {
  if (supportsClosedBy() || !dialog.value) {
    return
  }
  pressedOutside = isOutsideDialog(event, dialog.value)
}

function onDialogPointerUp(event: PointerEvent) {
  if (supportsClosedBy() || !dialog.value) {
    return
  }
  const shouldClose = pressedOutside && isOutsideDialog(event, dialog.value)
  pressedOutside = false
  if (shouldClose) {
    dialog.value.close()
  }
}

async function activate(event: MouseEvent) {
  if (target.value?.kind !== 'external' || event.button > 1) {
    return
  }
  event.preventDefault()
  const session = ++copySession
  trigger = event.currentTarget as HTMLAnchorElement
  selected.value = target.value
  copyFeedback.value = ''
  pressedOutside = false
  // 分章 SSR 不生成弹窗，激活后等待 Teleport 挂载再调用原生焦点管理。
  await nextTick()
  if (session === copySession && selected.value) {
    dialog.value?.showModal()
  }
}

function closeDialog() {
  dialog.value?.close()
}

function closed() {
  copySession++
  if (dialog.value) {
    dialog.value.returnValue = ''
  }
  pressedOutside = false
  selected.value = undefined
  copyFeedback.value = ''
  trigger?.focus()
  trigger = null
}

function applyCopyFeedback(session: number, message: string) {
  if (session === copySession && selected.value) {
    copyFeedback.value = message
  }
}

async function copy() {
  const currentTarget = selected.value
  if (!currentTarget) {
    return
  }
  const session = ++copySession
  try {
    await navigator.clipboard.writeText(currentTarget.href)
    applyCopyFeedback(session, '已复制')
  } catch {
    applyCopyFeedback(session, '复制失败，请手动复制地址')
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
      v-bind="{ closedby: 'any' }"
      class="blog-external-dialog"
      :aria-labelledby="titleId"
      :aria-describedby="descriptionId"
      @pointerdown="onDialogPointerDown"
      @pointerup="onDialogPointerUp"
      @close="closed"
    >
      <form method="dialog" class="blog-external-dialog-shell">
        <header class="blog-external-dialog-header">
          <div class="blog-external-dialog-heading">
            <span class="blog-external-dialog-badge" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                stroke-width="1.9"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M15 3h6v6" />
                <path d="M10 14 21 3" />
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              </svg>
            </span>
            <div class="min-w-0">
              <h1 :id="titleId" class="blog-external-dialog-title">即将离开本站</h1>
              <p class="blog-external-dialog-subtitle">外部链接安全确认</p>
            </div>
          </div>
          <button
            type="submit"
            value="close"
            class="blog-external-dialog-close"
            aria-label="关闭窗口"
          >
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </header>

        <div class="blog-external-dialog-body">
          <div class="blog-external-dialog-domain">
            <span class="blog-external-dialog-domain-label">
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
                <path d="M2 12h20" />
              </svg>
              <span>目标站点</span>
            </span>
            <div class="blog-external-dialog-domain-value">
              <strong class="blog-external-dialog-hostname">{{ selected.hostname }}</strong>
              <span
                class="blog-external-dialog-scheme"
                :data-insecure="destinationScheme === 'HTTP'"
                >{{ destinationScheme }}</span
              >
            </div>
          </div>

          <div class="blog-external-dialog-url-box">
            <p class="blog-external-dialog-url" :title="selected.href">{{ selected.href }}</p>
          </div>

          <p :id="descriptionId" class="blog-external-dialog-notice">
            你将前往上述外部网站，本站无法保证其内容与安全性，请注意核对完整地址。
          </p>

          <p v-if="copyFailed" class="blog-external-dialog-error" role="status">
            {{ copyFeedback }}
          </p>
          <span v-else class="sr-only" role="status" aria-live="polite">{{ copyFeedback }}</span>
        </div>

        <footer class="blog-external-dialog-footer">
          <button
            type="submit"
            value="cancel"
            autofocus
            class="blog-external-dialog-btn blog-external-dialog-btn-ghost"
          >
            取消
          </button>
          <button
            type="button"
            class="blog-external-dialog-btn blog-external-dialog-btn-secondary"
            :data-copied="copied"
            @click="copy"
          >
            <svg
              v-if="copied"
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>
            <span>{{ copied ? '已复制' : '复制链接' }}</span>
          </button>
          <a
            :href="selected.href"
            target="_blank"
            rel="noopener noreferrer"
            class="blog-external-dialog-btn blog-external-dialog-btn-primary"
            @click="closeDialog"
          >
            <span>继续访问</span>
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M7 7h10v10" />
              <path d="M7 17 17 7" />
            </svg>
          </a>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>
