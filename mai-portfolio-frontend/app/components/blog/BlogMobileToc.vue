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
  collapsed?: Set<string>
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
const filter = ref('')
const filtered = computed(() =>
  props.links.filter((link) => link.text.toLowerCase().includes(filter.value.trim().toLowerCase())),
)
const target = ref('')
const current = computed(() => props.links.find((link) => link.id === props.selected))
const activeId = computed(() => target.value || props.selected)
const position = computed(() => props.links.findIndex((link) => link.id === activeId.value))
const activeRow = computed(() => filtered.value.findIndex((link) => link.id === activeId.value))
const points = computed(() =>
  filtered.value.map((link, index) => ({
    x: 20 + (link.depth - props.minimumDepth) * 12,
    y: 24 + index * 32,
  })),
)
function rail(end: number) {
  return points.value
    .slice(0, end + 1)
    .map(({ x, y }, i) => {
      const prev = points.value[i - 1]
      if (!prev) return 'M' + x + ' ' + (y - 12) + ' V' + y
      const bend = Math.min(12, Math.abs(x - prev.x) / 2)
      return 'V' + (y - 16 - bend) + ' L' + x + ' ' + (y - 16 + bend) + ' V' + y
    })
    .join(' ')
}
function top() {
  open.value = false
  window.scrollTo({ top: 0, behavior: motion.value === 'reduce' ? 'instant' : 'smooth' })
}
const showPet = computed(() => Boolean(pet.value) && !petFailed.value)
const chapters = ref<HTMLElement>()
const perch = ref<string>()
function placePet() {
  const title = chapters.value?.querySelector<HTMLElement>('[aria-current] .truncate')
  perch.value = title
    ? `translate(${title.offsetLeft + title.offsetWidth + 5}px, ${title.offsetTop + Math.round(title.offsetHeight / 2) - 12}px)`
    : undefined
}
useResizeObserver(chapters, placePet)
watch([chapters, activeId, showPet, filtered], placePet, { flush: 'post' })
const motion = usePreferredReducedMotion()

function hop(event: TransitionEvent) {
  const image = event.currentTarget as HTMLImageElement
  image.animate(
    [0, -4, -2, -1, 0].map((y) => ({ translate: `0 ${y}px` })),
    { duration: 320, easing: 'steps(1, end)' },
  )
}

function jump(id: string) {
  open.value = false
  emit('navigate', id)
}
// VueUse 在重新启动及卸载时取消旧计时，收起时也撤销尚未完成的选择。
const { start, stop } = useTimeoutFn(jump, 350, { immediate: false })
function choose(id: string) {
  target.value = id
  if (motion.value === 'reduce' || !showPet.value) {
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
    filter.value = ''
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
      class="mobile-toc flex items-center gap-1 border-b border-default pl-2.5 pr-1.5"
    >
      <UPopover
        v-model:open="open"
        :ui="{
          content:
            'z-[36] overflow-hidden rounded-t-none rounded-b-2xl ring-0 border-b flex flex-col w-[var(--reka-popover-content-available-width)] max-h-[min(416px,60dvh,var(--reka-popover-content-available-height))] border-accented shadow-[0_18px_38px_rgb(16_24_23/18%)]',
        }"
        :content="{
          align: 'start',
          alignOffset: -10,
          sideOffset: 1,
          collisionPadding: 0,
          onOpenAutoFocus: focusChapter,
        }"
      >
        <button
          type="button"
          class="flex h-full min-w-0 flex-1 items-center gap-[9px] pr-0.5 text-left text-[13px] font-semibold tracking-[-0.01em]"
          :disabled="disabled"
        >
          <span class="sr-only">文章目录，阅读进度 {{ percent }}%</span>
          <svg class="size-[30px] shrink-0" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <circle
              cx="16"
              cy="16"
              r="13.5"
              stroke="var(--ui-border-accented)"
              stroke-width="2.2"
            />
            <circle
              v-if="percent"
              cx="16"
              cy="16"
              r="13.5"
              pathLength="100"
              stroke-dasharray="100"
              :stroke-dashoffset="100 - percent"
              transform="rotate(-90 16 16)"
              stroke-width="2.3"
              stroke-linecap="round"
              :stroke="percent === 100 ? 'var(--ui-success)' : 'var(--site-accent)'"
              class="progress"
            />
            <path
              v-if="percent === 100"
              d="M11 16.4 L14.4 19.6 L21.2 12.6"
              stroke="var(--ui-success)"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <!-- prettier-ignore -->
            <text
              v-else
              x="16"
              y="16.2"
              text-anchor="middle"
              dominant-baseline="central"
              fill="currentColor"
              class="text-[8.6px] font-bold tracking-[-0.04em] tabular-nums"
            >
              {{ percent }}<tspan fill="var(--ui-text-muted)" class="text-[6.2px] font-semibold">%</tspan>
            </text>
          </svg>
          <span class="flex-1 truncate">{{ current?.text || '本篇目录' }}</span>
          <UIcon
            name="i-lucide-chevron-down"
            class="size-[15px] shrink-0 motion-safe:transition-transform"
            :class="open ? 'rotate-180 text-(--site-accent)' : 'text-muted'"
          />
        </button>
        <template #content>
          <label
            class="flex shrink-0 items-center gap-2 border-b border-default bg-muted px-3 py-2 text-xs text-muted"
          >
            <UIcon name="i-lucide-search" />
            <input
              v-model="filter"
              type="search"
              aria-label="筛选章节标题"
              placeholder="筛选章节标题…"
              class="flex-1 min-w-0 outline-primary"
            />
          </label>
          <nav
            ref="chapters"
            aria-label="文章目录"
            class="chapters"
            :class="{ 'has-pet': showPet }"
          >
            <svg
              v-if="points.length"
              aria-hidden="true"
              class="pointer-events-none absolute top-0 left-0 overflow-visible"
              width="1"
              :height="points.length * 32 + 8"
              fill="none"
              stroke-linecap="round"
            >
              <path
                :d="rail(points.length - 1)"
                stroke="var(--ui-border-accented)"
                stroke-width="1.5"
              />
              <g v-if="points[activeRow]" stroke="var(--site-accent)">
                <path :d="rail(activeRow)" stroke-width="2" />
                <circle
                  :cx="points[activeRow]?.x"
                  :cy="points[activeRow]?.y"
                  r="3.5"
                  fill="var(--site-accent)"
                  stroke="var(--ui-bg)"
                  stroke-width="2"
                />
              </g>
            </svg>
            <button
              v-for="link in filtered"
              :key="link.id"
              type="button"
              :aria-current="link.id === activeId ? 'location' : undefined"
              :style="{ paddingInlineStart: 32 + (link.depth - minimumDepth) * 12 + 'px' }"
              class="flex w-full items-center text-left text-[12.5px] leading-[1.35] text-muted hover:text-highlighted focus-visible:-outline-offset-2"
              @click="choose(link.id)"
            >
              <span class="truncate">{{ link.text }}</span
              ><small v-if="collapsed?.has(link.id)" class="shrink-0"> · 已折叠</small>
            </button>
            <p v-if="!filtered.length" class="p-4 text-sm text-muted">没有匹配的章节</p>
            <img
              v-if="showPet && perch"
              :src="pet"
              alt=""
              class="pet"
              :style="{ transform: perch }"
              @transitionstart="hop"
              @error="petFailed = true"
            />
          </nav>
          <div
            class="grid shrink-0 grid-cols-3 divide-x divide-default border-t border-default bg-muted/50 text-xs"
          >
            <button
              type="button"
              class="py-2.5 disabled:opacity-40"
              :disabled="position <= 0"
              @click="choose(links[position - 1]!.id)"
            >
              ↑ 上一节
            </button>
            <button
              type="button"
              class="py-2.5 disabled:opacity-40"
              :disabled="position < 0 || position >= links.length - 1"
              @click="choose(links[position + 1]!.id)"
            >
              ↓ 下一节
            </button>
            <button type="button" @click="top">⇧ 回顶</button>
          </div>
        </template>
      </UPopover>
      <span class="h-4 w-px shrink-0 bg-(--ui-border-accented)" aria-hidden="true" />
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
  height: 45px;
  z-index: 25;
  background: color-mix(in srgb, var(--ui-bg) 88%, transparent);
  backdrop-filter: blur(10px);
}
.chapters {
  position: relative;
  width: 100%;
  max-height: min(416px, 60dvh, var(--reka-popover-content-available-height));
  overflow: auto;
  overscroll-behavior: contain;
  padding-block: 8px;
}
.chapters button {
  height: 32px;
  padding-right: 4px;
}
.has-pet button {
  padding-right: 40px;
}
.chapters [aria-current] {
  color: var(--site-accent);
  font-weight: 620;
}
.pet {
  position: absolute;
  inset: 0 auto auto 0;
  width: 32px;
  height: 28px;
  image-rendering: pixelated;
  pointer-events: none;
  filter: drop-shadow(0 1px 0 rgb(35 51 48 / 14%));
}
.pet:where(.dark *) {
  filter: drop-shadow(0 0 1px rgb(180 201 187 / 36%));
}
@media (prefers-reduced-motion: no-preference) {
  .progress {
    transition:
      stroke-dashoffset 140ms linear,
      stroke 200ms ease;
  }
  .pet {
    transition: transform 300ms cubic-bezier(0.22, 1, 0.36, 1);
  }
}
</style>
