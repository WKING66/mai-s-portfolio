<script setup lang="ts">
import { computed } from 'vue'
import type { SiteProfileResponse } from '../../api/profile'
import { resolveProfileHeadline, resolveProfileIntro } from '../../constants/home'

const props = defineProps<{ profile: SiteProfileResponse }>()
const profileHeadline = computed(() => resolveProfileHeadline(props.profile))
const profileIntro = computed(() => resolveProfileIntro(props.profile))
</script>

<template>
  <section id="about" class="home-hero" aria-labelledby="profile-name">
    <div class="hero-copy-block">
      <p class="home-eyebrow">{{ profile.displayName }}手记 · 写作与开发</p>
      <h1 id="profile-name">
        你好，我是{{ profile.displayName }}。<br /><em>{{ profileHeadline }}</em>
      </h1>
      <p class="hero-copy">{{ profileIntro }}</p>
      <div class="hero-actions">
        <a href="#projects" class="hero-primary">看看我的项目 ↓</a>
        <NuxtLink to="/blog" class="hero-secondary">读技术笔记 ↗</NuxtLink>
        <a
          v-if="profile.githubUrl"
          :href="profile.githubUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="hero-link"
          >GitHub ↗</a
        >
      </div>
    </div>
    <!-- 装饰性枝叶插画，随明暗主题自动复用全站语义 token，不参与读屏朗读。 -->
    <svg
      class="hero-art"
      aria-hidden="true"
      viewBox="0 0 440 300"
      fill="none"
      stroke="currentColor"
    >
      <circle cx="218" cy="146" r="130" fill="var(--site-surface)" stroke="var(--site-line)" />
      <circle cx="167" cy="105" r="42" stroke="none" fill="var(--site-cite)" opacity=".74" />
      <path
        d="M42 270Q260 274 380 32M95 263Q152 222 148 166M192 229Q275 232 358 176M264 188Q288 135 272 72"
        stroke-width="2"
        stroke-linecap="round"
      />
      <path
        transform="translate(99 261) rotate(-70) scale(0.62)"
        fill="currentColor"
        opacity="0.43"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(115 246) rotate(-18) scale(0.75)"
        fill="currentColor"
        opacity="0.54"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(140 216) rotate(-130) scale(0.88)"
        fill="currentColor"
        opacity="0.65"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(146 192) rotate(-45) scale(1.01)"
        fill="currentColor"
        opacity="0.76"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(155 247) rotate(22) scale(0.62)"
        fill="currentColor"
        opacity="0.87"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(190 231) rotate(-87) scale(0.75)"
        fill="currentColor"
        opacity="0.43"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(228 222) rotate(31) scale(0.88)"
        fill="currentColor"
        opacity="0.54"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(260 213) rotate(-38) scale(1.01)"
        fill="currentColor"
        opacity="0.65"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(294 202) rotate(8) scale(0.62)"
        fill="currentColor"
        opacity="0.76"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(319 193) rotate(-54) scale(0.75)"
        fill="currentColor"
        opacity="0.87"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(272 174) rotate(-115) scale(0.88)"
        fill="currentColor"
        opacity="0.43"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(280 145) rotate(-53) scale(1.01)"
        fill="currentColor"
        opacity="0.54"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(277 111) rotate(-118) scale(0.62)"
        fill="currentColor"
        opacity="0.65"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(293 157) rotate(-10) scale(0.75)"
        fill="currentColor"
        opacity="0.76"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(319 124) rotate(-83) scale(0.88)"
        fill="currentColor"
        opacity="0.87"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(345 92) rotate(-14) scale(1.01)"
        fill="currentColor"
        opacity="0.43"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(363 62) rotate(-88) scale(0.62)"
        fill="currentColor"
        opacity="0.54"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <path
        transform="translate(377 39) rotate(-19) scale(0.75)"
        fill="currentColor"
        opacity="0.65"
        stroke="none"
        d="M0 0Q22-21 78-4Q31 11 0 0"
      />
      <rect x="65" y="116" width="20" height="39" rx="3" stroke="var(--site-cite)" />
      <text x="69" y="131" fill="var(--site-cite)" stroke="none" font-size="12">
        手
        <tspan x="69" dy="16">记</tspan>
      </text>
    </svg>
  </section>
</template>

<style scoped>
.home-hero {
  display: grid;
  grid-template-columns: 1.36fr 1fr;
  gap: 4%;
  align-items: center;
  padding-block: clamp(46px, 5vw, 76px);
}
.home-eyebrow {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--site-accent);
  border-left: 2px solid var(--site-accent);
  padding-left: 12px;
}
h1 {
  font-size: clamp(33px, 4vw, 49px);
  font-weight: 600;
  letter-spacing: 0.01em;
  line-height: 1.45;
  text-wrap: balance;
  margin: 16px 0 20px;
}
h1 em {
  font-style: normal;
  color: var(--site-accent);
}
.hero-copy {
  max-width: 31em;
  font-size: 16px;
  line-height: 1.95;
  color: var(--site-muted);
}
.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 20px;
  margin-top: 26px;
  font-size: 14px;
  font-weight: 600;
}
.hero-primary {
  padding: 10px 20px;
  border-radius: 30px;
  background: var(--site-accent);
  color: var(--site-inverted);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 19%),
    var(--site-shadow);
  transition:
    background-color 0.2s ease,
    transform 0.2s ease;
}
.hero-primary:hover,
.hero-primary:focus-visible {
  background: var(--site-primary-hover);
  color: var(--site-inverted);
  transform: translateY(-2px);
}
.hero-secondary {
  padding: 4px 0;
  border-bottom: 1px solid var(--site-border-accented);
  color: var(--site-text);
  transition:
    color 0.2s ease,
    border-color 0.2s ease;
}
.hero-secondary:hover,
.hero-secondary:focus-visible {
  color: var(--site-accent);
  border-color: var(--site-accent);
}
.hero-link {
  color: var(--site-muted);
  transition: color 0.2s ease;
}
.hero-link:hover,
.hero-link:focus-visible {
  color: var(--site-accent);
}
.hero-art {
  width: 100%;
  display: block;
  color: var(--site-accent);
}
@media (max-width: 860px) {
  .home-hero {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 22px;
    padding: 36px 0 24px;
  }
  h1 {
    font-size: clamp(28px, 7.6vw, 40px);
  }
  .hero-art {
    height: 176px;
  }
  .hero-actions {
    gap: 12px 16px;
    font-size: 13px;
  }
  .hero-primary {
    padding: 9px 15px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .hero-primary,
  .hero-secondary,
  .hero-link {
    transition: none;
  }
  .hero-primary:hover,
  .hero-primary:focus-visible {
    transform: none;
  }
}
</style>
