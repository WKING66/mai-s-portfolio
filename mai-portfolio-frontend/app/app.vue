<script setup lang="ts">
import { useSiteTheme } from './composables/useSiteTheme'
import { useAuthState } from './composables/useAuthState'
import { usePortfolioStore } from './stores/portfolio'
import { SEO_SITE_NAME } from '#shared/utils/seo'

const route = useRoute()
const auth = useAuthState()
const { theme, initialize } = useSiteTheme()
const portfolioStore = usePortfolioStore()
const isAuthPage = computed(() => ['/login', '/register', '/admin/login'].includes(route.path))
const showAssistant = computed(
  () => !route.meta.immersiveWorkbench && !route.path.startsWith('/admin') && !isAuthPage.value,
)
// 直达博客或项目子页时即使尚未拉取 profile，也使用站点配置中的站长昵称，避免回退为泛称。
const assistantDisplayName = computed(
  () =>
    portfolioStore.profile?.data?.displayName?.trim() ||
    SEO_SITE_NAME.split('·')[0]?.trim() ||
    '站长',
)
// html 已预留 stable gutter 时不重复补偿；保持 Reka 的滚动锁、焦点陷阱与恢复逻辑。
const scrollBody = {
  padding:
    import.meta.client &&
    getComputedStyle(document.documentElement).scrollbarGutter.includes('stable')
      ? 0
      : true,
  margin: 0,
}
// 首次水合时保留 head 脚本已绘制的主题，不能用 SSR 的未知状态覆盖它。
useHead(() => {
  const paintedTheme =
    theme.value || (import.meta.client ? document.documentElement.dataset.theme : undefined)
  return {
    htmlAttrs: { 'data-theme': paintedTheme, class: paintedTheme === 'dark' ? 'dark' : undefined },
  }
})
onMounted(initialize)
</script>

<template>
  <UApp :toaster="{ position: 'top-center', ui: { viewport: 'top-22' } }" :scroll-body="scrollBody">
    <!-- 普通选择器统一不锁背景滚动，避免重复补偿滚动条造成整页抖动。 -->
    <UTheme :props="{ select: { content: { bodyLock: false, position: 'popper' } } }">
      <div :class="route.meta.immersiveWorkbench ? 'editor-workspace-shell' : 'site-stage'">
        <!-- 页头不随页面卸载，账户状态、主题与导航尺寸不会在路由切换时重置。 -->
        <SiteHeader :restore-session="!isAuthPage" />
        <NuxtLoadingIndicator :height="2" color="var(--site-accent)" />
        <NuxtPage />
        <SiteFooter v-if="!route.meta.immersiveWorkbench && !route.path.startsWith('/admin/')" />
      </div>
      <!-- AI 向导提升为全局单实例，跨公开页跳转不中断流式回复、历史与引用标题缓存。 -->
      <SiteHomeAssistant
        v-if="showAssistant"
        :show-pending-launcher="route.path === '/'"
        :launcher-session-ready="route.path !== '/' || auth.displayReady.value"
        :name="assistantDisplayName"
        :github-url="portfolioStore.profile?.data?.githubUrl"
        :email="portfolioStore.profile?.data?.email"
      />
    </UTheme>
  </UApp>
</template>

<style scoped>
/* 公开主站容器启用内联尺寸容器查询，并随桌面端 AI 并排推挤宽度平滑让出右侧空间。 */
.site-stage {
  min-width: 0;
  min-height: 100svh;
  container: site / inline-size;
  margin-inline-end: var(--site-assistant-offset, 0px);
  transition: margin-inline-end 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
:global(:root[data-assistant-resizing='true']) .site-stage {
  transition: none;
}
/* 沉浸工作台由页头和剩余空间组成；页面无需第三个滚动容器，也不隐藏根滚动条掩盖尺寸。 */
.editor-workspace-shell {
  height: 100dvh;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.editor-workspace-shell :deep(.site-header) {
  flex: 0 0 auto;
}
@media (prefers-reduced-motion: reduce) {
  .site-stage {
    transition: none;
  }
}
</style>
