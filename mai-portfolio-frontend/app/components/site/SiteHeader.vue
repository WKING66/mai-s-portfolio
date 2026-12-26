<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { useAuthState } from '../../composables/useAuthState'
import { useSiteNavigation } from '../../composables/useSiteNavigation'
import { useSiteTheme } from '../../composables/useSiteTheme'
import { LOGIN_MESSAGES } from '../../constants/messages'
import {
  ACCOUNT_MENU_MESSAGES,
  BLOG_MOBILE_TOC_EVENT,
  SITE_MOBILE_NAV_EVENT,
  SITE_NAVIGATION,
} from '../../constants/navigation'
import { useFeedback } from '../../composables/useFeedback'
const headerElement = useTemplateRef<HTMLElement>('header')
let headerObserver: ResizeObserver | undefined
// 1. 挂载后测量实际导航高度，供锚点和吸顶目录复用。
onMounted(() => {
  // 内容换行、字体缩放和浏览器缩放均使用实测高度；不按设备型号分支。
  headerObserver = new ResizeObserver((entries) => {
    const height = entries[0]?.borderBoxSize[0]?.blockSize
    if (height && headerElement.value?.isConnected) {
      document.documentElement.style.setProperty('--site-header-height', height + 'px')
    }
  })
  if (headerElement.value) {
    headerObserver.observe(headerElement.value)
  }
})
// 2. 卸载时释放尺寸观察器及布局变量，避免下次挂载沿用旧高度。
onBeforeUnmount(() => {
  headerObserver?.disconnect()
  document.documentElement.style.removeProperty('--site-header-height')
})

// 登录/注册页自行恢复会话，其余页面共用这一次查询；NuxtLink 跳转不重置权限状态。
const props = withDefaults(defineProps<{ restoreSession?: boolean }>(), { restoreSession: true })
const headerRoute = useRoute()
const adminRoute = computed(
  () => headerRoute.path.startsWith('/admin/') && !headerRoute.meta.immersiveWorkbench,
)
const authState = useAuthState()
const feedback = useFeedback()
const { activeSection, mobileOpen, selectSection } = useSiteNavigation()
const { theme, toggleTheme } = useSiteTheme()
const mobileItems = computed<DropdownMenuItem[]>(() =>
  SITE_NAVIGATION.map((item) => ({
    label: item.label,
    to: item.href,
    active: activeSection.value === item.id,
    onSelect: () => selectSection(item.id),
  })),
)

function restoreHeaderSession() {
  if (props.restoreSession && !authState.displayReady.value) {
    // 在反馈层统一忽略切号或登出后过期的恢复请求，只提示当前会话的真实失败。
    void authState
      .ensureSession()
      .catch((cause) => feedback.error(cause, LOGIN_MESSAGES.sessionFailed))
  }
}
function onMobileTocState(event: Event) {
  const detail = (event as CustomEvent<{ open?: boolean }>).detail
  if (detail?.open && mobileOpen.value) {
    mobileOpen.value = false
  }
}

onMounted(() => {
  // 普通页面共用同一个会话恢复；从其他页面返回首页时也确认展示快照对应的身份。
  watch(() => headerRoute.path, restoreHeaderSession, { immediate: true })
  // 顶栏移动端菜单与博客移动端目录严格互斥，避免双浮层叠压。
  watch(mobileOpen, (open) => {
    if (open && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(SITE_MOBILE_NAV_EVENT, { detail: { open: true } }))
    }
  })
  window.addEventListener(BLOG_MOBILE_TOC_EVENT, onMobileTocState)
})
onBeforeUnmount(() => {
  window.removeEventListener(BLOG_MOBILE_TOC_EVENT, onMobileTocState)
})
</script>

<template>
  <header ref="header" class="site-header sticky top-0 z-30 border-b border-line">
    <div
      class="site-container flex min-h-18 flex-wrap items-center justify-between gap-3 py-3 sm:gap-5"
      :class="{ 'admin-header-container': adminRoute }"
    >
      <NuxtLink
        class="flex shrink-0 items-center gap-2.5 whitespace-nowrap font-extrabold tracking-tight no-underline"
        to="/#about"
        @click="selectSection('about')"
      >
        <span
          class="brand-mark grid size-8 place-items-center rounded-lg text-sm font-semibold"
          aria-hidden="true"
        >
          M
        </span>
        <span v-if="adminRoute">管理后台</span
        ><template v-else
          ><span class="hidden sm:inline">阿霾 · 个人作品集</span
          ><span class="sm:hidden">阿霾</span></template
        >
      </NuxtLink>
      <nav class="flex min-w-0 flex-wrap items-center gap-2 sm:gap-4" aria-label="主导航">
        <NuxtLink
          v-for="item in adminRoute ? [] : SITE_NAVIGATION"
          :key="item.id"
          :to="item.href"
          :aria-current="activeSection === item.id ? 'location' : undefined"
          :data-nav-section="item.id"
          class="site-nav-link hidden whitespace-nowrap text-sm no-underline transition-colors md:inline"
          :class="
            activeSection === item.id ? 'text-accent font-semibold' : 'text-muted hover:text-ink'
          "
          @click="selectSection(item.id)"
        >
          {{ item.label }}
        </NuxtLink>
        <UButton
          v-if="adminRoute"
          to="/"
          color="neutral"
          variant="ghost"
          icon="i-lucide-external-link"
          class="hidden sm:inline-flex"
          >公开站点</UButton
        >
        <AccountMenu />
        <UButton
          class="theme-toggle"
          color="neutral"
          variant="outline"
          size="lg"
          square
          :aria-label="theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'"
          @click="toggleTheme"
        >
          <UIcon name="i-lucide-moon" class="theme-icon-light size-5 shrink-0" aria-hidden="true" />
          <UIcon name="i-lucide-sun" class="theme-icon-dark size-5 shrink-0" aria-hidden="true" />
        </UButton>
        <!-- Reka/Nuxt UI 管理焦点、方向键、Escape 和点击外部关闭，不自行实现菜单键盘协议。 -->
        <UDropdownMenu
          v-if="!adminRoute"
          v-model:open="mobileOpen"
          :modal="false"
          :items="mobileItems"
          :content="{ align: 'end', sideOffset: 12 }"
          :ui="{ content: 'w-48 rounded-lg p-1' }"
          class="site-mobile-nav-menu md:hidden"
        >
          <UButton
            class="site-mobile-nav-trigger rounded-lg md:hidden"
            color="neutral"
            variant="outline"
            size="lg"
            icon="i-lucide-menu"
            :aria-label="ACCOUNT_MENU_MESSAGES.mobileNavigation"
          />
        </UDropdownMenu>
      </nav>
    </div>
  </header>
</template>

<style scoped>
.admin-header-container {
  max-width: none;
}
.site-header {
  background: var(--site-bg);
}
.brand-mark {
  background: var(--site-accent);
  color: var(--site-inverted);
}
.site-nav-link {
  position: relative;
  padding-block: 8px;
}
.site-nav-link[aria-current='location']::after {
  content: '';
  position: absolute;
  height: 2px;
  inset-inline: 0;
  bottom: 0;
  border-radius: 2px;
  background: var(--site-accent);
}
/* 首绘脚本先于水合设置根主题，两个图标随 HTML 一起到达。 */
.theme-icon-dark {
  display: none;
}
:global(:root[data-theme='dark'] .theme-toggle .theme-icon-light) {
  display: none;
}
:global(:root[data-theme='dark'] .theme-toggle .theme-icon-dark) {
  display: inline-block;
}
.theme-toggle {
  background: var(--site-surface);
  cursor: pointer;
}
/* 桌面端 AI 侧边栏挤压主站宽度至 <= 720px 时，将横向导航项折叠至下拉菜单避免双行换行。 */
@container site (max-width: 720px) {
  .site-nav-link {
    display: none;
  }
  .site-mobile-nav-menu,
  .site-mobile-nav-trigger {
    display: inline-flex;
  }
}
</style>
