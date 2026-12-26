/** 公开栏目与账户菜单统一使用这些文案和链接，不依赖用户名推断权限。 */
export const SITE_NAVIGATION = [
  { id: 'about', href: '/#about', label: '关于我' },
  { id: 'projects', href: '/#projects', label: '项目' },
  { id: 'blog', href: '/#blog', label: '博客' },
  { id: 'stack', href: '/#stack', label: '技术栈' },
  { id: 'contact', href: '/#contact', label: '联系' },
] as const

export type SiteSection = (typeof SITE_NAVIGATION)[number]['id']

export const SITE_MOBILE_NAV_EVENT = 'site:mobile-nav-drawer'
export const BLOG_MOBILE_TOC_EVENT = 'blog:mobile-toc-drawer'

export const ACCOUNT_MENU_MESSAGES = {
  account: '账户',
  verifying: '正在恢复账户…',
  login: '登录',
  personalCenter: '个人中心',
  manageProjects: '管理后台',
  logout: '退出登录',
  loggingOut: '正在退出…',
  logoutFailed: '退出登录失败，请重试。',
  mobileNavigation: '打开页面导航',
} as const
