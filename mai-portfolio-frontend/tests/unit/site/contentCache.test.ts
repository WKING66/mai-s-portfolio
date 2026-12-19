import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import type { ApiResponse } from '../../../app/api/types'
import { ref } from 'vue'
import { usePortfolioStore } from '../../../app/stores/portfolio'
import { AUTH_ACCESS } from '../../../app/constants/auth'
import { ApiRequestError } from '../../../app/api/request'
import { useBlogApi } from '../../../app/api/blogs'
import { useManagementStore } from '../../../app/stores/management'
import { PROFILE_PUBLIC_DATA_KEY } from '../../../app/constants/profile'
import { useSiteProfile, useSiteProfileApi } from '../../../app/api/profile'
import { useProjectApi, usePublicProjects, type ProjectEditor } from '../../../app/api/projects'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  useFetch: vi.fn(),
  clearNuxtData: vi.fn(),
  allowed: true,
  pinia: null as Pinia | null,
}))
vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({ request: mocks.request, canAccess: () => mocks.allowed }),
}))
vi.mock('#app', () => {
  return {
    useFetch: mocks.useFetch,
    clearNuxtData: mocks.clearNuxtData,
    useNuxtApp: () => ({
      $pinia: mocks.pinia,
      runWithContext: (fn: () => unknown) => fn(),
      payload: { data: {} },
      static: { data: {} },
    }),
  }
})

const envelope = <T>(data: T): ApiResponse<T> => ({ code: 'OK', data, message: '', details: [] })
const project: ProjectEditor = {
  id: 1,
  slug: 'test',
  title: 'title',
  summary: 'summary',
  contribution: 'contribution',
  outcome: null,
  timeLabel: null,
  tags: [],
  links: [],
  featured: false,
  sortOrder: 0,
  status: 'DRAFT',
  version: 0,
  publishedAt: null,
  updatedAt: '2026-10-07T00:00:00',
}
beforeEach(() => {
  mocks.pinia = createPinia()
  setActivePinia(mocks.pinia)
  mocks.request.mockReset()
  mocks.useFetch.mockReset()
  mocks.clearNuxtData.mockReset()
  mocks.allowed = true
})
function publicRequest(value: unknown) {
  const data = ref<unknown>(null)
  const response = Promise.resolve().then(() => {
    data.value = value
    return { data }
  })
  return Object.assign(response, { data })
}

describe('API-level Pinia cache behavior', () => {
  it('reuses the completed public profile on client navigation', async () => {
    const value = envelope({ displayName: '公开昵称', techStack: [] })
    mocks.useFetch.mockReturnValue(publicRequest(value))
    await useSiteProfile()
    expect(usePortfolioStore().profile).toEqual(value)
    const options = mocks.useFetch.mock.calls[0]![1]
    expect(options.getCachedData(PROFILE_PUBLIC_DATA_KEY, {}, { cause: 'initial' })).toEqual(value)
  })
  it('falls back to the Nuxt SSR payload during hydration', async () => {
    mocks.useFetch.mockReturnValue(publicRequest(null))
    await useSiteProfile()
    const cached = envelope({ displayName: 'SSR' })
    expect(
      mocks.useFetch.mock.calls[0]![1].getCachedData(
        PROFILE_PUBLIC_DATA_KEY,
        {
          isHydrating: true,
          payload: { data: { [PROFILE_PUBLIC_DATA_KEY]: cached } },
        },
        { cause: 'initial' },
      ),
    ).toEqual(cached)
  })
  it('never caches a management page as PUBLIC', async () => {
    mocks.useFetch.mockReturnValue(
      publicRequest(envelope({ view: 'MANAGE', page: 1, size: 4, items: [project] })),
    )
    await usePublicProjects(1, 4)
    expect(usePortfolioStore().projects).toEqual({})
  })
  it('does not refill public caches from a response started before a mutation', async () => {
    mocks.useFetch.mockReturnValue(
      publicRequest(envelope({ view: 'PUBLIC', page: 1, size: 4, total: 0, items: [] })),
    )
    const reading = usePublicProjects(1, 4)
    usePortfolioStore().invalidateProjects()
    await reading
    expect(usePortfolioStore().projects).toEqual({})
  })
  it('does not re-fetch shared tags, details or managed lists on route reuse', async () => {
    mocks.request
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(project)
      .mockResolvedValueOnce({ view: 'MANAGE', page: 1, size: 20, total: 1, items: [project] })
    const api = useProjectApi()
    await api.getProjectTags()
    await api.getProject(1)
    await api.getManagedProjects()
    await api.getProjectTags()
    await api.getProject(1)
    await api.getManagedProjects()
    expect(mocks.request).toHaveBeenCalledTimes(3)
    await api.getProject(1, true)
    expect(mocks.request).toHaveBeenCalledTimes(4)
  })
  it('updates detail and invalidates public/list caches after a write', async () => {
    const store = useManagementStore()
    store.lists.all = { view: 'MANAGE', page: 1, size: 20, total: 1, items: [project] }
    const publicStore = usePortfolioStore()
    publicStore.projects.cached = envelope({
      view: 'PUBLIC',
      page: 1,
      size: 4,
      total: 0,
      items: [],
    })
    mocks.request.mockResolvedValue({ ...project, version: 1 })
    await useProjectApi().changeProjectStatus(1, 0, true)
    expect(store.projects[1]?.version).toBe(1)
    expect(store.lists).toEqual({})
    expect(publicStore.projects).toEqual({})
    expect(mocks.clearNuxtData).toHaveBeenCalled()
  })
  it('reuses public editor snapshots but invalidates the public profile only after successful update', async () => {
    const profile = {
      displayName: '作者',
      headline: 'headline',
      intro: 'intro',
      githubUrl: null,
      email: null,
      updatedAt: '2026-10-07T00:00:00',
      avatarUrl: null,
      resumeUrl: null,
    }
    mocks.request.mockResolvedValue(profile)
    const api = useSiteProfileApi()
    await api.getProfile()
    await api.getProfile()
    expect(mocks.request).toHaveBeenCalledTimes(1)
    usePortfolioStore().profile = envelope({ ...profile, techStack: [] })
    await api.updateProfile(profile)
    expect(usePortfolioStore().profile).toBeNull()
    expect(mocks.clearNuxtData).toHaveBeenCalledTimes(1)
    expect(mocks.clearNuxtData).toHaveBeenCalledWith(PROFILE_PUBLIC_DATA_KEY)
  })
  it('reuses a saved project preview and lets an explicit public refresh bypass the snapshot', async () => {
    const store = useManagementStore()
    const saved = {
      ...project,
      cover: { assetId: 19, url: '/api/v1/media/private/19', alt: null },
    }
    store.projects[1] = saved
    expect(await useProjectApi().getProject(1)).toEqual(saved)
    expect(mocks.request).not.toHaveBeenCalled()

    const cached = envelope({ avatarUrl: '/api/v1/media/public/19/' + 'a'.repeat(32) })
    mocks.useFetch.mockReturnValue(publicRequest(cached))
    await useSiteProfile()
    const { getCachedData } = mocks.useFetch.mock.calls[0]![1]
    expect(getCachedData(PROFILE_PUBLIC_DATA_KEY, {}, { cause: 'initial' })).toEqual(cached)
    expect(getCachedData(PROFILE_PUBLIC_DATA_KEY, {}, { cause: 'refresh:manual' })).toBeUndefined()
  })
})

it('separates managed project caches by page size', async () => {
  mocks.request.mockResolvedValue({ view: 'MANAGE', page: 1, size: 5, total: 18, items: [project] })
  const api = useProjectApi()
  await api.getManagedProjects({ page: 1, size: 5 })
  await api.getManagedProjects({ page: 1, size: 10 })
  await api.getManagedProjects({ page: 1, size: 5 })
  expect(mocks.request).toHaveBeenCalledTimes(2)
  expect(mocks.request.mock.calls[0]![1].query.size).toBe(5)
  expect(mocks.request.mock.calls[1]![1].query.size).toBe(10)
})

it('isolates project caches by trimmed keyword and status', async () => {
  mocks.request.mockResolvedValue({ view: 'MANAGE', page: 1, size: 20, total: 1, items: [project] })
  const api = useProjectApi()
  await api.getManagedProjects({ keyword: ' Vue ' })
  await api.getManagedProjects({ keyword: 'Vue' })
  await api.getManagedProjects({ keyword: 'Redis' })
  await api.getManagedProjects({ keyword: 'Vue', status: 'DRAFT' })
  expect(mocks.request).toHaveBeenCalledTimes(3)
  expect(mocks.request.mock.calls[0]![1].query).toEqual({
    view: 'MANAGE',
    page: 1,
    size: 20,
    keyword: 'Vue',
  })
  expect(mocks.request.mock.calls[2]![1].query).toEqual({
    view: 'MANAGE',
    page: 1,
    size: 20,
    keyword: 'Vue',
    status: 'DRAFT',
  })
})

it('sends blog management search without changing public query rules', async () => {
  mocks.request.mockResolvedValue({ view: 'MANAGE', page: 1, size: 5, total: 0, items: [] })
  const api = useBlogApi()
  await api.list({ page: 1, size: 5, keyword: '  algorithms  ', status: 'PUBLISHED' })
  expect(mocks.request.mock.calls[0]![1].query).toEqual({
    view: 'MANAGE',
    page: 1,
    size: 5,
    keyword: 'algorithms',
    status: 'PUBLISHED',
  })
  await api.list({ keyword: '  ' })
  expect(mocks.request.mock.calls[1]![1].query).toEqual({ view: 'MANAGE', page: 1, size: 20 })
})

it('accepts null-data delete success and keeps the existing revision request contract', async () => {
  mocks.request.mockResolvedValue(null)
  const body = { revision: 2, requestId: 'e89a3a56-dc86-4cd7-a40b-45d25b777540' }
  await useBlogApi().remove(7, body)
  expect(mocks.request).toHaveBeenCalledWith(
    '/api/v1/blogs/7',
    { method: 'DELETE', body },
    AUTH_ACCESS.OWNER,
    expect.any(String),
  )
  expect(mocks.clearNuxtData).toHaveBeenCalledOnce()
})
it('treats already-deleted 404 as complete but never swallows revision conflicts', async () => {
  const api = useBlogApi()
  const body = { revision: 2, requestId: 'e89a3a56-dc86-4cd7-a40b-45d25b777540' }
  mocks.request.mockRejectedValueOnce(new ApiRequestError('not found', 404, 'NOT_FOUND'))
  await api.remove(7, body)
  expect(mocks.clearNuxtData).toHaveBeenCalledOnce()
  mocks.request.mockRejectedValueOnce(
    new ApiRequestError('revision conflict', 409, 'DOCUMENT_REVISION_CONFLICT'),
  )
  await expect(api.remove(7, body)).rejects.toThrow('revision conflict')
  expect(mocks.clearNuxtData).toHaveBeenCalledOnce()
})
