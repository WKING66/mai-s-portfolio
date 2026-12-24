<script setup lang="ts">
import { markPublicPage, validProfile, validList } from '../utils/site/publicPageSsr'
import { computed } from 'vue'
import { resolveProfileHeadline, resolveProfileIntro } from '../constants/home'
import { BLOG_PATH, type BlogPage } from '../api/blogs'
import { BLOG_HOME_ARTICLE_COUNT, BLOG_PUBLIC_CACHE_PREFIX, BLOG_VIEW } from '../constants/blogs'
import type { ApiResponse } from '../api/types'
import { publicFetchTimeoutMs } from '../api/request'
import { useSiteProfile } from '../api/profile'
import { SITE_MESSAGES } from '../constants/messages'
import { usePublicProjects } from '../api/projects'
import { HOME_PROJECT_LIMIT, PROJECT_MESSAGES } from '../constants/projects'
import { createProfileStructuredData, SEO_SITE_NAME } from '#shared/utils/seo'
import { useReadErrorFeedback } from '../composables/useFeedback'

// 1. 公开资料与项目并行读取；水合复用 SSR 快照，不等待账号会话恢复。
const [profileRequest, projectsRequest, articlesRequest] = await Promise.all([
  useSiteProfile(),
  usePublicProjects(1, HOME_PROJECT_LIMIT),
  useFetch<ApiResponse<BlogPage>>(BLOG_PATH, {
    key: BLOG_PUBLIC_CACHE_PREFIX + 'home',
    query: { view: BLOG_VIEW.PUBLIC, page: 1, size: BLOG_HOME_ARTICLE_COUNT },
    timeout: publicFetchTimeoutMs(),
    retry: 0,
  }),
])
const { data: profileResponse, error: profileError } = profileRequest
if (import.meta.server) {
  markPublicPage(
    validProfile(profileResponse.value, profileError.value),
    validList(projectsRequest.data.value, projectsRequest.error.value),
    validList(articlesRequest.data.value, articlesRequest.error.value),
  )
}
const siteProfile = computed(() =>
  profileResponse.value?.code === 'OK' ? profileResponse.value.data : null,
)
const { data: projectListResponse, error: projectsError } = projectsRequest
const featuredProjectPage = computed(() => projectListResponse.value?.data)
// 2. 两类读取失败分别展示，不能以空结果冒充请求成功。
useReadErrorFeedback(() => profileError.value, SITE_MESSAGES.profileLoadFailed)
useReadErrorFeedback(() => projectsError.value, PROJECT_MESSAGES.loadFailed)

// 3. SEO 与结构化数据只消费当前公开资料，优先读取后台 headline/intro，空值时再回退默认文案。
const profileHeadline = computed(() => resolveProfileHeadline(siteProfile.value))
const profileIntro = computed(() => resolveProfileIntro(siteProfile.value))
const { siteOrigin } = usePortfolioSeo({
  title: () =>
    siteProfile.value
      ? siteProfile.value.displayName + ' · ' + profileHeadline.value
      : SEO_SITE_NAME,
  description: () => profileHeadline.value,
  canonicalPath: '/',
  available: () => !profileError.value && Boolean(siteProfile.value),
})
useHead(() => {
  const structuredData = createProfileStructuredData(
    siteOrigin,
    profileError.value || !siteProfile.value
      ? null
      : { ...siteProfile.value, headline: profileHeadline.value, intro: profileIntro.value },
  )
  return {
    script: structuredData
      ? [
          {
            key: 'portfolio-profile',
            type: 'application/ld+json',
            textContent: JSON.stringify(structuredData),
          },
        ]
      : [],
  }
})

const articles = computed(() => articlesRequest.data.value?.data?.items ?? [])
useReadErrorFeedback(() => articlesRequest.error.value, '文章读取失败，请重试。')
const displayDate = useBlogDate()
</script>

<template>
  <div class="home-canvas">
    <main
      class="site-container home-page"
      data-home-content
      data-assistant-source-type="page"
      data-assistant-source-title="首页"
    >
      <UButton
        v-if="profileError"
        class="my-10"
        color="neutral"
        variant="outline"
        @click="profileRequest.refresh()"
        >重新读取资料</UButton
      >
      <ProfileHero v-else-if="siteProfile" :profile="siteProfile" />
      <SiteHomeAsk />
      <template v-if="siteProfile">
        <div class="home-pair">
          <section id="projects" class="home-section" aria-labelledby="projects-title">
            <div class="home-section-head">
              <div>
                <p class="home-label">01 / PROJECTS</p>
                <h2 id="projects-title">代表作</h2>
              </div>
              <NuxtLink to="/projects">全部项目 ↗</NuxtLink>
            </div>
            <UButton
              v-if="projectsError"
              color="neutral"
              variant="outline"
              @click="projectsRequest.refresh()"
              >重新读取项目</UButton
            >
            <div v-else-if="featuredProjectPage?.items.length" class="home-projects">
              <ProjectCard
                v-for="project in featuredProjectPage.items"
                :key="project.id"
                :project="project"
                home-card
                compact-on-mobile
                motion
              />
            </div>
            <p v-else class="home-empty">
              {{ SITE_MESSAGES.projectsEmpty }}
              <a
                v-if="siteProfile.githubUrl"
                :href="siteProfile.githubUrl"
                target="_blank"
                rel="noopener noreferrer"
                >去 GitHub 看看 ↗</a
              >
            </p>
          </section>
          <section id="blog" class="home-section home-notes" aria-labelledby="blog-title">
            <div class="home-section-head">
              <div>
                <p class="home-label">02 / NOTES</p>
                <h2 id="blog-title">技术笔记</h2>
              </div>
              <NuxtLink to="/blog">全部笔记 ↗</NuxtLink>
            </div>
            <UButton
              v-if="articlesRequest.error.value"
              color="neutral"
              variant="outline"
              @click="articlesRequest.refresh()"
              >重新读取文章</UButton
            >
            <div v-else-if="articles.length" class="home-notes-list">
              <NuxtLink
                v-for="article in articles"
                :key="article.id"
                :to="'/blog/' + encodeURIComponent(article.slug ?? '')"
                class="home-note"
              >
                <time v-if="article.publishedAt" :datetime="article.publishedAt">{{
                  displayDate(article.publishedAt)
                }}</time>
                <div class="home-note-copy">
                  <h3>{{ article.title }}</h3>
                  <p v-if="article.summary">{{ article.summary }}</p>
                </div>
                <span class="home-note-arrow" aria-hidden="true">↗</span>
              </NuxtLink>
            </div>
            <p v-else class="home-empty">文章尚未发布。</p>
          </section>
        </div>
        <section id="stack" class="home-section home-about" aria-labelledby="learning-title">
          <div>
            <p class="home-label">03 / ABOUT</p>
            <h2 id="learning-title">技术之外，也是普通学生。</h2>
            <p class="home-description">{{ profileIntro }}</p>
            <div v-if="siteProfile.techStack.length" class="home-tags">
              <span v-for="tag in siteProfile.techStack" :key="tag.slug">{{ tag.name }}</span>
            </div>
          </div>
          <aside>
            <p class="home-label">AWAY FROM THE KEYBOARD</p>
            <h3>写累了，就弹会儿电吉他。</h3>
            <p>代码之外，也会在宿舍插上静音耳放，练一会儿电吉他。这里希望保留一点这样的日常。</p>
          </aside>
        </section>
        <section id="contact" class="home-contact">
          <h2>保持联系。</h2>
          <p>如果你也在学习，或对某个小项目感兴趣，欢迎来聊聊。</p>
          <div>
            <a
              v-if="siteProfile.githubUrl"
              :href="siteProfile.githubUrl"
              target="_blank"
              rel="noopener noreferrer"
              >GitHub ↗</a
            ><a v-if="siteProfile.email" :href="'mailto:' + siteProfile.email">{{
              siteProfile.email
            }}</a>
          </div>
        </section>
      </template>
    </main>
  </div>
</template>
<style scoped>
.home-canvas {
  background: linear-gradient(
    160deg,
    color-mix(in srgb, var(--site-cite) 4%, var(--site-bg)),
    var(--site-bg) 65%
  );
}
.home-page {
  max-width: 1100px;
}
/* 首页短栏目共用可视区中线定位，避免底部锚点都被钳制到同一个滚动位置。
   路由、首屏锚点恢复与导航高亮均读取这份 scroll-margin。 */
.home-page :where(section[id]) {
  scroll-margin-top: calc((100svh + var(--site-header-height)) / 2);
}
.home-pair {
  padding: 54px 0 64px;
}
.home-pair > section + section {
  margin-top: 58px;
}
.home-section {
  padding: 0;
}
.home-section h2,
.home-contact h2 {
  font-size: 27px;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.35;
}
.home-label {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  color: var(--site-accent);
  letter-spacing: 0.12em;
  border-left: 2px solid var(--site-accent);
  padding-left: 12px;
  margin-bottom: 6px;
}
.home-section-head {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 22px;
}
.home-section a,
.home-contact a {
  color: var(--site-accent);
}
.home-section-head > a {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}
.home-projects {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.home-description {
  color: var(--site-muted);
  font-size: 14px;
  line-height: 1.95;
  margin: 17px 0;
}
.home-notes-list {
  display: flex;
  flex-direction: column;
}
.home-note {
  display: flex;
  align-items: center;
  gap: 26px;
  padding: 30px 4px;
  border-top: 1px solid var(--site-line);
  text-decoration: none;
  transition:
    border-color 200ms ease,
    transform 200ms ease;
}
.home-note:last-child {
  border-bottom: 1px solid var(--site-line);
}
.home-note:hover,
.home-note:focus-visible {
  border-top-color: var(--site-accent);
  transform: translateY(-2px);
}
.home-note:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 3px;
  border-radius: 6px;
}
.home-note time {
  flex: 0 0 auto;
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--site-accent);
  white-space: nowrap;
}
.home-note-copy {
  flex: 1;
  min-width: 0;
}
.home-note h3 {
  font-size: 18px;
  font-weight: 600;
  color: var(--site-text);
  transition: color 200ms ease;
}
.home-note:hover h3,
.home-note:focus-visible h3 {
  color: var(--site-accent);
}
.home-note p {
  font-size: 15px;
  color: var(--site-muted);
  line-height: 1.75;
  margin-top: 4px;
}
.home-note-arrow {
  font-size: 22px;
  color: var(--site-accent);
  margin-left: auto;
  transition: transform 200ms ease;
}
.home-note:hover .home-note-arrow,
.home-note:focus-visible .home-note-arrow {
  transform: translate(3px, -3px);
}
.home-about {
  display: grid;
  grid-template-columns: 1.3fr 1fr;
  gap: 70px;
  padding: 50px 0;
  border-top: 1px solid var(--site-line);
}
.home-about aside {
  background: color-mix(in srgb, var(--site-cite) 2%, var(--site-surface));
  border: 1px solid var(--site-line);
  padding: 28px;
  border-radius: 12px;
}
.home-about h3 {
  font-size: 21px;
  margin: 14px 0;
}
.home-about aside > p:last-child {
  color: var(--site-muted);
  font-size: 14px;
  line-height: 1.9;
}
.home-tags {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: 12px;
}
.home-tags span {
  padding: 3px 10px;
  border: 1px solid var(--site-line);
  border-radius: 5px;
  background: var(--site-bg-muted);
}
.home-contact {
  border-top: 1px solid var(--site-line);
  padding: 35px 0 60px;
}
.home-contact p {
  font-size: 14px;
  color: var(--site-muted);
  margin: 14px 0;
}
.home-contact > div {
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
  font-size: 14px;
}
.home-empty {
  padding: 30px;
  border: 1px solid var(--site-line);
  border-radius: 12px;
  color: var(--site-muted);
}
@media (max-width: 700px) {
  .home-pair {
    padding: 32px 0 48px;
  }
  .home-pair > section + section {
    margin-top: 36px;
  }
  .home-about {
    grid-template-columns: 1fr;
    gap: 26px;
    padding: 34px 0;
  }
  .home-note {
    display: block;
    padding: 22px 4px;
  }
  .home-note time {
    display: block;
    margin-bottom: 6px;
    font-size: 13px;
  }
  .home-note h3 {
    font-size: 17px;
  }
  .home-note p {
    font-size: 14px;
  }
  .home-note-arrow {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .home-note,
  .home-note h3,
  .home-note-arrow {
    transition: none;
  }
  .home-note:hover,
  .home-note:focus-visible,
  .home-note:hover .home-note-arrow,
  .home-note:focus-visible .home-note-arrow {
    transform: none;
  }
}
</style>
