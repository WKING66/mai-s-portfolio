<script setup lang="ts">
import { navigateTo } from '#app'
import { ADMIN_PATHS } from '../../../constants/admin'
import { AUTH_ACCESS } from '../../../constants/auth'

definePageMeta({ auth: AUTH_ACCESS.OWNER })
useSeoMeta({ title: '知识与索引', robots: 'noindex,nofollow' })

await navigateTo(ADMIN_PATHS.knowledge, { replace: true })
</script>
<template>
  <div class="py-12 text-center text-sm text-muted">正在跳转至知识与索引…</div>
</template>
