<script setup lang="ts">
import type { TocLink } from 'comark/plugins/toc'
import {
  usePreferredReducedMotion,
  useResizeObserver,
  useTimeoutFn,
  useWindowScroll,
  useWindowSize,
} from '@vueuse/core'
import { computeReadingProgress } from '../../utils/blog/readingProgress'

const props = defineProps<{
  links: TocLink[]
  selected: string
  minimumDepth: number
  disabled: boolean
  searchOpen?: boolean
  petSrc?: string
}>()
const emit = defineEmits<{ navigate: [id: string]; search: []; closeSearch: [] }>()
const config = useRuntimeConfig()
const pet = computed(() => props.petSrc ?? config.public.tocPetUrl)
const petFailed = ref(false)
watch(pet, () => {
  petFailed.value = false
})

// 仅在正文进入阅读区后挂载。长文渐进排版也会改变可滚动距离。
const { y } = useWindowScroll()
const { height } = useWindowSize()
const pageHeight = ref(0)
useResizeObserver(document.body, () => {
  pageHeight.value = document.documentElement.scrollHeight
})
const percent = computed(() =>
  Math.round(computeReadingProgress(y.value, pageHeight.value, height.value) * 100),
)

const open = ref(false)
const target = ref('')
const current = computed(() => props.links.find((link) => link.id === props.selected))
const petIndex = computed(() =>
  Math.max(
    0,
    props.links.findIndex((link) => link.id === (target.value || props.selected)),
  ),
)
const motion = usePreferredReducedMotion()

function jump(id: string) {
  open.value = false
  emit('navigate', id)
}
// VueUse 在重新启动及卸载时取消旧计时，收起时也撤销尚未完成的选择。
const { start, stop } = useTimeoutFn(jump, 350, { immediate: false })
function choose(id: string) {
  target.value = id
  if (motion.value === 'reduce' || petFailed.value || !pet.value) {
    stop()
    jump(id)
  } else {
    start(id)
  }
}
watch(open, (expanded) => {
  if (expanded) {
    emit('closeSearch')
  } else {
    stop()
    target.value = ''
  }
})
watch(
  () => props.searchOpen,
  (searching) => {
    if (searching) {
      open.value = false
    }
  },
)
function focusChapter(event: Event) {
  event.preventDefault()
  const panel = event.target as HTMLElement
  panel.querySelector<HTMLElement>('[aria-current]')?.focus()
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="y > 0"
      class="mobile-toc flex items-center gap-2 border-b border-default bg-default px-3"
    >
      <span
        class="progress-ring"
        :style="{ '--progress': percent + '%' }"
        role="progressbar"
        aria-label="阅读进度"
        :aria-valuenow="percent"
      >
        <span>{{ percent === 100 ? '✓' : percent + '%' }}</span>
      </span>
      <UPopover
        v-model:open="open"
        :ui="{ content: 'z-[36]' }"
        :content="{ align: 'start', sideOffset: 6, onOpenAutoFocus: focusChapter }"
      >
        <button
          type="button"
          class="flex h-full min-w-0 flex-1 items-center gap-2 text-sm font-medium"
          :disabled="disabled"
        >
          <span class="sr-only">文章目录</span>
          <span class="truncate">{{ current?.text || '本篇目录' }}</span>
          <UIcon :name="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="shrink-0" />
        </button>
        <template #content>
          <nav aria-label="文章目录" class="chapters">
            <img
              v-if="pet && !petFailed"
              :src="pet"
              alt=""
              class="pet"
              :style="{ '--row': petIndex }"
              @error="petFailed = true"
            />
            <button
              v-for="link in links"
              :key="link.id"
              type="button"
              :aria-current="link.id === selected ? 'location' : undefined"
              :style="{ paddingInlineStart: (link.depth - minimumDepth + 1) * 0.8 + 'rem' }"
              class="block w-full truncate border-l-2 border-default pr-3 text-left text-sm hover:bg-elevated focus-visible:-outline-offset-2"
              @click="choose(link.id)"
            >
              {{ link.text }}
            </button>
          </nav>
        </template>
      </UPopover>
      <UButton
        icon="i-lucide-search"
        aria-label="查找正文"
        :aria-expanded="searchOpen"
        color="neutral"
        variant="ghost"
        :disabled="disabled"
        @click="emit('search')"
      />
    </div>
  </Teleport>
</template>

<style scoped>
.mobile-toc {
  position: fixed;
  inset: var(--site-header-height) 0 auto;
  height: 48px;
  z-index: 25;
}
.progress-ring {
  display: grid;
  padding: 3px;
  background: conic-gradient(var(--site-accent) var(--progress), var(--ui-border) 0);
  border-radius: 50%;
}
.progress-ring span {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  background: var(--ui-bg);
  border-radius: 50%;
  font: 600 10px/1 system-ui;
}
.chapters {
  --row-height: 2.75rem;
  position: relative;
  width: min(26rem, calc(100vw - 1.5rem));
  max-height: min(55dvh, var(--reka-popover-content-available-height));
  overflow: auto;
  overscroll-behavior: contain;
  padding: 0.5rem 0 0.5rem 3rem;
}
.chapters button {
  height: var(--row-height);
}
.chapters [aria-current] {
  color: var(--site-accent);
  border-color: currentColor;
  font-weight: 600;
  background: color-mix(in srgb, currentColor 8%, transparent);
}
.pet {
  position: absolute;
  left: 6px;
  top: 0.5rem;
  width: 36px;
  height: var(--row-height);
  object-fit: contain;
  pointer-events: none;
  transform: translateY(calc(var(--row) * 100%));
  transition: transform 320ms ease-in-out;
}
@media (prefers-reduced-motion: reduce) {
  .pet {
    transition: none;
  }
}
</style>
