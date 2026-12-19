import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import type { ApiResponse } from '../../../app/api/types'
import { ref } from 'vue'
import { HOME_PROJECT_LIMIT, PROJECT_PAGE_SIZE } from '../../../app/constants/projects'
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
    createError: (message: string) => new Error(message),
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
    mocks.request.mockResolvedValue({ ...project, version: 1 })
    await useProjectApi().changeProjectStatus(1, 0, true)
    expect(store.projects[1]?.version).toBe(1)
    expect(store.lists).toEqual({})
    expect(mocks.clearNuxtData).toHaveBeenCalledOnce()
    const isPublicProjectKey = mocks.clearNuxtData.mock.calls[0]![0]
    expect(isPublicProjectKey('projects:PUBLIC:1:4')).toBe(true)
    expect(isPublicProjectKey(PROFILE_PUBLIC_DATA_KEY)).toBe(false)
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

describe('public project visibility on navigation', () => {
  it.each([HOME_PROJECT_LIMIT, PROJECT_PAGE_SIZE])(
    'rechecks a visiting session after a separate management session unpublishes (size %s)',
    async (size) => {
      const visitor = mocks.pinia
      const published = envelope({ view: 'PUBLIC', page: 1, size, total: 1, items: [project] })
      const unpublished = envelope({ view: 'PUBLIC', page: 1, size, total: 0, items: [] })
      let visiblePage = published
      const readPublicPage = vi.fn(async () => visiblePage)
      const nuxtApp = {
        isHydrating: true,
        payload: { data: { ['projects:PUBLIC:1:' + size]: published } },
      }
      mocks.useFetch.mockImplementation(async (_, options) => {
        const cached = options.getCachedData(options.key(), nuxtApp, { cause: 'initial' })
        return { data: ref(cached ?? (await readPublicPage())), status: ref('success') }
      })
      const hydrated = await usePublicProjects(1, size)
      expect(hydrated.data.value).toEqual(published)
      expect(readPublicPage).not.toHaveBeenCalled()

      mocks.pinia = createPinia()
      mocks.request.mockImplementationOnce(async () => {
        visiblePage = unpublished
        return project
      })
      await useProjectApi().changeProjectStatus(project.id, project.version, false)
      expect(mocks.request.mock.calls[0]?.[0]).toBe('/api/v1/projects/1/unpublish')

      mocks.pinia = visitor
      nuxtApp.isHydrating = false
      const revisited = await usePublicProjects(1, size)
      expect(readPublicPage).toHaveBeenCalledOnce()
      expect(revisited.data.value).toEqual(unpublished)
    },
  )

  it.each([HOME_PROJECT_LIMIT, PROJECT_PAGE_SIZE])(
    'reuses only initial hydration and hides the previous projection during and after a failed read (size %s)',
    async (size) => {
      const published = envelope({ view: 'PUBLIC', page: 1, size, total: 1, items: [project] })
      const data = ref(published)
      const status = ref('success')
      mocks.useFetch.mockResolvedValue({ data, status })
      const view = await usePublicProjects(1, size)
      const options = mocks.useFetch.mock.calls[0]![1]
      const key = options.key()
      const payload = { data: { [key]: published } }
      expect(
        options.getCachedData(key, { isHydrating: true, payload }, { cause: 'initial' }),
      ).toEqual(published)
      expect(
        options.getCachedData(key, { isHydrating: false, payload }, { cause: 'initial' }),
      ).toBeUndefined()
      expect(
        options.getCachedData(key, { isHydrating: true, payload }, { cause: 'refresh:manual' }),
      ).toBeUndefined()
      expect(options.cache).toBe('no-store')
      expect(options.credentials).toBe('omit')
      expect(view.data.value).toEqual(published)

      status.value = 'pending'
      expect(view.data.value).toBeUndefined()
      status.value = 'error'
      expect(view.data.value).toBeUndefined()
      const fresh = envelope({ view: 'PUBLIC', page: 1, size, total: 0, items: [] })
      data.value = fresh
      status.value = 'success'
      expect(view.data.value).toEqual(fresh)
      expect(() => options.transform(envelope({ ...published.data, view: 'MANAGE' }))).toThrow()
    },
  )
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
