<script setup lang="ts">
import { useMediaQuery } from '@vueuse/core'
import AgentSettingsEditor from '../../components/admin/AgentSettingsEditor.vue'
import { AUTH_ACCESS } from '../../constants/auth'

const desktop = useMediaQuery('(min-width: 1024px) and (min-height: 640px)')

// 首次水合沿用服务端布局，挂载后再同步桌面工作台高度。
const mounted = ref(false)
onMounted(() => {
  mounted.value = true
})
const contained = computed(() => mounted.value && desktop.value)

definePageMeta({ auth: AUTH_ACCESS.OWNER })
useSeoMeta({ title: '数字人配置中心', robots: 'noindex,nofollow' })
</script>

<template>
  <AdminShell
    :contained="contained"
    title="数字人配置中心"
    description="管理模型接入、执行顺序与数字人的回答风格。"
  >
    <AgentSettingsEditor :contained="contained" />
  </AdminShell>
</template>
