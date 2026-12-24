/** 首页自我介绍兜底文案；仅当后台公开资料对应字段为空时回退使用。 */
export const HOME_INTRO = '计算机大三在读，主学 Java，也在探索 AI Agent。'
export const HOME_ABOUT =
  '从职高接触计算机，到专科、专升本，现在继续读计算机专业大三。我更想弄清楚一个功能为什么这样实现，而不只是把它跑起来。代码之外，也会弹电吉他。'

/** 优先使用后台维护的公开定位，空字符串时回退默认简介，保持页面、SEO 与结构化数据同源。 */
export function resolveProfileHeadline(profile: { headline?: string | null } | null | undefined): string {
  return profile?.headline?.trim() || HOME_INTRO
}

/** 优先使用后台维护的公开介绍，空字符串时回退默认介绍，避免后台更新与首页展示脱节。 */
export function resolveProfileIntro(profile: { intro?: string | null } | null | undefined): string {
  return profile?.intro?.trim() || HOME_ABOUT
}
