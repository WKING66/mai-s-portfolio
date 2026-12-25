<script setup lang="ts">
import AgentSettingsEditor from '../../components/admin/AgentSettingsEditor.vue'
import { AUTH_ACCESS } from '../../constants/auth'

definePageMeta({ auth: AUTH_ACCESS.OWNER })
useSeoMeta({ title: '数字人配置中心', robots: 'noindex,nofollow' })
</script>

<template>
  <AdminShell
    contained
    title="数字人配置中心"
    description="管理模型供应商、执行链、提示词版本与站点保护策略。"
  >
    <AgentSettingsEditor />
  </AdminShell>
</template>
