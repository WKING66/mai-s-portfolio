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
    <!-- 站主头像与旁白：无外框与卡片底色，保留留白呼吸感。 -->
    <aside class="profile-note">
      <img
        :src="profile.avatarUrl || '/images/home/avatar.jpg'"
        :alt="profile.displayName + '的头像'"
        width="144"
        height="144"
        decoding="async"
      />
      <div class="profile-meta">
        <p class="profile-name">{{ profile.displayName }}</p>
        <p class="profile-caption">写一点代码，记一些笔记。<br />屏幕之外，也会弹电吉他。</p>
      </div>
    </aside>
  </section>
</template>

<style scoped>
.home-hero {
  display: grid;
  grid-template-columns: minmax(0, 1.36fr) minmax(200px, 270px);
  gap: clamp(24px, 4%, 56px);
  align-items: center;
  padding: clamp(28px, 3.4vw, 48px) 0 clamp(24px, 3vw, 40px);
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
.profile-note {
  text-align: center;
}
.profile-note img {
  width: 144px;
  height: 144px;
  border-radius: 50%;
  object-fit: cover;
  display: block;
  margin: 0 auto 16px;
}
.profile-name {
  font-size: 21px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--site-text);
}
.profile-caption {
  font-size: 13px;
  color: var(--site-muted);
  margin-top: 8px;
  line-height: 1.85;
}
@media (max-width: 860px) {
  .home-hero {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 22px;
    padding: 32px 0 22px;
  }
  h1 {
    font-size: clamp(28px, 7.6vw, 40px);
  }
  .profile-note {
    display: flex;
    align-items: center;
    gap: 16px;
    text-align: left;
  }
  .profile-note img {
    width: 72px;
    height: 72px;
    margin: 0;
    flex-shrink: 0;
  }
  .profile-name {
    font-size: 18px;
  }
  .profile-caption {
    margin-top: 4px;
    font-size: 12.5px;
    line-height: 1.65;
  }
  .hero-actions {
    gap: 12px 16px;
    font-size: 13px;
  }
  .hero-primary {
    padding: 9px 15px;
  }
}
@container site (max-width: 760px) {
  .home-hero {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 22px;
    padding: 28px 0 20px;
  }
  .profile-note {
    display: flex;
    align-items: center;
    gap: 16px;
    text-align: left;
  }
  .profile-note img {
    width: 72px;
    height: 72px;
    margin: 0;
    flex-shrink: 0;
  }
  .profile-name {
    font-size: 18px;
  }
  .profile-caption {
    margin-top: 4px;
    font-size: 12.5px;
    line-height: 1.65;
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
