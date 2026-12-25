import { SEO_NOINDEX, SEO_SITE_NAME } from './shared/utils/seo'
import { THEME_BOOTSTRAP_SCRIPT } from './app/utils/site/siteTheme'
import { SCROLL_RESTORATION_BOOTSTRAP_SCRIPT } from './app/utils/site/scrollPosition'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export default defineNuxtConfig({
  compatibilityDate: '2026-09-26',
  devtools: { enabled: false },
  // 关闭 SSR 内联样式：避免每次文章回源响应重复内联约 65 KB 组件与 KaTeX <style>，
  // 统一走 <head> 中阻塞渲染且带 1 年 immutable 缓存的外链样式表，消除冗余传输且不引入 FOUC。
  features: { inlineStyles: false },
  modules: ['@comark/nuxt', '@nuxt/ui', '@pinia/nuxt', '@nuxt/eslint'],
  // 排版统一交给 Prettier；ESLint 保留业务质量与控制流程检查。
  eslint: { config: { stylistic: false } },
  // 复用已有主题和系统字体，不引入远程字体请求或第二套主题状态。
  ui: { fonts: false, colorMode: false, prose: true },
  icon: {
    clientBundle: { icons: ['lucide:moon', 'lucide:sun'] },
    serverBundle: { collections: ['lucide'] },
  },
  css: ['~/assets/css/main.css'],
  // 斜杠菜单与编辑器共享 ProseMirror 类，避免开发预构建和直接加载的 DecorationSet 混用。
  vite: {
    worker: { format: 'es' },
    resolve: {
      alias: {
        // 同一标准实体表用于页面和 Worker，避免 browser 条件入口访问 document。
        'decode-named-character-reference': require.resolve('decode-named-character-reference'),
      },
    },
    optimizeDeps: {
      include: ['@tiptap/suggestion', '@tiptap/pm/state', '@tiptap/pm/view'],
    },
  },
  runtimeConfig: {
    // 仅服务端使用，供 sitemap/llms 与就绪探针匿名访问后端；不暴露到客户端。
    backendUrl: process.env.NUXT_BACKEND_URL || 'http://127.0.0.1:9333',
    // 仅暴露客户端需要的公钥、站点地址与目录桌宠静态资源地址，不包含后端凭据。
    public: { authRsaPublicKey: '', siteUrl: '', tocPetUrl: '/images/toc-pet.svg' },
  },
  routeRules: {
    '/api/agent/v1/**': {
      proxy: `${process.env.NUXT_BACKEND_URL || 'http://127.0.0.1:9333'}/api/agent/v1/**`,
    },
    '/api/v1/**': {
      proxy: `${process.env.NUXT_BACKEND_URL || 'http://127.0.0.1:9333'}/api/v1/**`,
    },
    '/api/v1/media/**': {
      // 直连模式由浏览器跟随授权后的 302，开发备用代理也保留 Location 和 no-store。
      proxy: {
        to: `${process.env.NUXT_BACKEND_URL || 'http://127.0.0.1:9333'}/api/v1/media/**`,
        fetchOptions: { redirect: 'manual' },
      },
    },
    '/admin/**': { headers: { 'X-Robots-Tag': SEO_NOINDEX } },
    '/account': { headers: { 'X-Robots-Tag': SEO_NOINDEX } },
    '/login': { headers: { 'X-Robots-Tag': SEO_NOINDEX } },
    '/register': { headers: { 'X-Robots-Tag': SEO_NOINDEX } },
    '/forbidden': { headers: { 'X-Robots-Tag': SEO_NOINDEX } },
  },
  // Nuxt UI 默认把全部 Prose 组件注册为全局懒加载组件，入口预取会把未使用的 ProseImg
  // （含 motion-v 图像动效）带上每个页面；正文通过显式映射使用所需 Prose，其余模板走自动导入。
  hooks: {
    // Nitro 默认 JSON 错误直接 send，绕开 beforeResponse。先让 Nuxt 处理 HTML。
    'nitro:config'(config) {
      const handlers = config.errorHandler
      if (handlers) {
        config.errorHandler = [
          ...[handlers].flat(),
          // 虚拟模块会将路径嵌入 JS 字符串，统一分隔符以免反斜杠被转义。
          fileURLToPath(new URL('./server/pageError.ts', import.meta.url)).replaceAll('\\', '/'),
        ]
      }
    },
    'components:extend'(components) {
      for (const component of components) {
        if (
          component.filePath.includes('@nuxt/ui') &&
          component.filePath.includes('runtime/components/prose')
        ) {
          component.global = false
        }
      }
    },
  },
  app: {
    head: {
      htmlAttrs: { lang: 'zh-CN' },
      title: SEO_SITE_NAME,
      link: [{ rel: 'icon', type: 'image/x-icon', href: '/favicon.ico', sizes: 'any' }],
      script: [
        // 1. 绘制前恢复用户主题；全站样式按该主题提供统一底色。
        { key: 'site-theme-bootstrap', innerHTML: THEME_BOOTSTRAP_SCRIPT, tagPriority: 'critical' },
        // 2. 在 Nuxt 客户端启动前恢复滚动位置，避免刷新先绘制顶部再跳回。
        {
          key: 'site-scroll-restoration',
          innerHTML: SCROLL_RESTORATION_BOOTSTRAP_SCRIPT,
          tagPriority: 'critical',
        },
      ],
    },
  },
})
