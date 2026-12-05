<script setup lang="ts">
import { AUTH_ACCESS } from '../../constants/auth'

definePageMeta({ auth: AUTH_ACCESS.OWNER })
useSeoMeta({ title: '知识与索引', robots: 'noindex,nofollow' })
</script>

<template>
  <AdminShell
    title="知识与索引"
    description="统一管理博客文章的新建、导入与上下架，查看站内知识入库状态、执行同步队列对账补录，并调整每篇文档的可见等级与索引。"
  >
    <AdminKnowledgeWorkspace />
  </AdminShell>
</template>
