import { clearNuxtData, createError, useFetch, useNuxtApp } from '#app'
import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useManagementStore } from '../stores/management'
import type { ApiResponse } from './types'
import { publicFetchTimeoutMs } from './request'
import { useAuthState } from '../composables/useAuthState'
import { PROJECT_PATH, PROJECT_MESSAGES } from '../constants/projects'
import { AUTH_ACCESS } from '../constants/auth'

export interface ProjectTag {
  id: number
  name: string
  slug: string
  group: string
  logoKey: string | null
}
export interface ProjectLink {
  type: 'CODE' | 'DEMO' | 'DOCUMENTATION' | 'OTHER'
  label: string | null
  url: string
  visible: boolean | null
  sortOrder: number
}
export interface PublicProject {
  id: number
  slug: string | null
  title: string
  summary: string
  contribution: string
  outcome: string | null
  timeLabel: string | null
  tags: ProjectTag[]
  links: Pick<ProjectLink, 'type' | 'label' | 'url'>[]
  cover?: { assetId: number; url: string; alt: string | null } | null
}
export interface ProjectEditor extends PublicProject {
  links: ProjectLink[]
  status: 'DRAFT' | 'PUBLISHED'
  featured: boolean
  sortOrder: number
  version: number
  publishedAt: string | null
  updatedAt: string
}
export interface ProjectPage<T> {
  view: 'PUBLIC' | 'MANAGE'
  page: number
  size: number
  total: number
  items: T[]
}
export interface ProjectManageQuery {
  page?: number
  size?: number
  keyword?: string
  status?: ProjectEditor['status']
}
export interface ProjectInput {
  version?: number
  slug: string
  title: string
  summary: string
  contribution: string
  outcome: string
  timeLabel: string
  tagIds: number[]
  links: ProjectLink[]
  featured: boolean
  sortOrder: number
  coverMediaId?: number | null
}

export function usePublicProjects(page: MaybeRefOrGetter<number>, size: number) {
  // 明确 PUBLIC，站长 Cookie 不改变查询范围；不与管理列表共用缓存键。
  const key = () => 'projects:PUBLIC:' + toValue(page) + ':' + size
  const response = useFetch<ApiResponse<ProjectPage<PublicProject>>>(PROJECT_PATH, {
    query: computed(() => ({ view: 'PUBLIC', page: toValue(page), size })),
    key,
    timeout: publicFetchTimeoutMs(),
    retry: 0,
    $fetch: globalThis.$fetch,
    credentials: 'omit',
    cache: 'no-store',
    // 只交接本次 SSR 的公开快照；回访须重新核实项目是否仍公开。
    getCachedData: (cacheKey, nuxtApp, { cause }) =>
      cause === 'initial' && nuxtApp.isHydrating ? nuxtApp.payload.data[cacheKey] : undefined,
    transform(projects) {
      if (projects.code !== 'OK' || projects.data?.view !== 'PUBLIC') {
        throw createError(PROJECT_MESSAGES.loadFailed)
      }
      return projects
    },
  })
  // Nuxt 换分页键时可能暂存上一页；仅展示本次核实成功的响应，失败和等待期间均隐藏旧投影。
  return response.then((result) => ({
    ...result,
    data: computed(() => (result.status.value === 'success' ? result.data.value : undefined)),
  }))
}

/** 在 setup 时绑定 Nuxt 会话，事件/await 之后不再尝试获取隐式组件上下文。 */
export function useProjectApi() {
  const authState = useAuthState()
  const nuxtApp = useNuxtApp()
  const managementStore = useManagementStore(nuxtApp.$pinia)
  async function projectRequest<T>(
    path: string,
    options: Parameters<typeof $fetch>[1] = {},
  ): Promise<T> {
    const requestResult = await authState.request<T>(
      path,
      options,
      AUTH_ACCESS.OWNER,
      PROJECT_MESSAGES.saveFailed,
    )
    if (requestResult === null) {
      throw new Error(PROJECT_MESSAGES.loadFailed)
    }
    return requestResult
  }
  function getManagedProjects(
    { page = 1, size = 20, status, keyword = '' }: ProjectManageQuery = {},
    force = false,
  ) {
    const term = keyword.trim()
    const fetcher = () =>
      projectRequest<ProjectPage<ProjectEditor>>(PROJECT_PATH, {
        query: {
          view: 'MANAGE',
          page,
          size,
          ...(status ? { status } : {}),
          ...(term ? { keyword: term } : {}),
        },
      })
    if (!authState.canAccess(AUTH_ACCESS.OWNER)) {
      return fetcher()
    }
    return managementStore.getList(JSON.stringify([page, size, status ?? '', term]), fetcher, force)
  }
  function getProject(id: number, force = false) {
    const fetcher = () => projectRequest<ProjectEditor>(PROJECT_PATH + '/' + id)
    return authState.canAccess(AUTH_ACCESS.OWNER)
      ? managementStore.getProject(id, fetcher, force)
      : fetcher()
  }
  function getProjectTags() {
    const fetcher = () => projectRequest<ProjectTag[]>('/api/v1/tags', { query: { kind: 'TECH' } })
    return authState.canAccess(AUTH_ACCESS.OWNER) ? managementStore.getTags(fetcher) : fetcher()
  }
  function accept(project: ProjectEditor) {
    managementStore.acceptProject(project)
    nuxtApp.runWithContext(() => clearNuxtData((key) => key.startsWith('projects:PUBLIC:')))
    return project
  }
  async function saveProject(id: number | null, body: ProjectInput) {
    return accept(
      await projectRequest<ProjectEditor>(id === null ? PROJECT_PATH : PROJECT_PATH + '/' + id, {
        method: id === null ? 'POST' : 'PATCH',
        body,
      }),
    )
  }
  async function changeProjectStatus(id: number, version: number, publish: boolean) {
    return accept(
      await projectRequest<ProjectEditor>(
        PROJECT_PATH + '/' + id + (publish ? '/publish' : '/unpublish'),
        {
          method: 'POST',
          body: { version },
        },
      ),
    )
  }
  return { getManagedProjects, getProject, getProjectTags, saveProject, changeProjectStatus }
}
