import { clearNuxtData, useFetch, useNuxtApp } from '#app'
import { watch } from 'vue'
import { usePortfolioStore } from '../stores/portfolio'
import { useManagementStore } from '../stores/management'
import type { ApiResponse } from './types'
import { publicFetchTimeoutMs } from './request'
import { useAuthState } from '../composables/useAuthState'
import { AUTH_ACCESS } from '../constants/auth'
import { PROFILE_PATHS, PROFILE_MESSAGES, PROFILE_PUBLIC_DATA_KEY } from '../constants/profile'

export interface TechTagResponse {
  name: string
  slug: string
  group: string
  logoKey: string | null
}

export interface SiteProfileResponse extends UpdateProfileRequest {
  avatarUrl: string | null
  resumeUrl: string | null
  techStack: TechTagResponse[]
}

export function useSiteProfile() {
  // SSR 只向公开接口读取资料，使用 Nuxt payload 交给浏览器。
  const portfolioStore = usePortfolioStore(useNuxtApp().$pinia)
  const profileRevision = portfolioStore.profileRevision
  const response = useFetch<ApiResponse<SiteProfileResponse>>(PROFILE_PATHS.api, {
    key: PROFILE_PUBLIC_DATA_KEY,
    timeout: publicFetchTimeoutMs(),
    retry: 0,
    $fetch: globalThis.$fetch,
    credentials: 'omit',
    getCachedData: (key, nuxtApp, { cause }) => {
      if (cause !== 'initial') {
        return undefined
      }
      return nuxtApp.isHydrating ? nuxtApp.payload.data[key] : (portfolioStore.profile ?? undefined)
    },
  })
  if (!import.meta.server) {
    // 浏览器跨页复用公开资料；编辑成功前启动的请求不能回填旧资料。
    watch(
      response.data,
      (profileResponse) => {
        if (portfolioStore.profileRevision === profileRevision && profileResponse?.code === 'OK') {
          portfolioStore.profile = profileResponse
        }
      },
      { immediate: true },
    )
  }
  return response
}

export interface UpdateProfileRequest {
  displayName: string
  headline: string
  intro: string
  githubUrl: string | null
  email: string | null
  /** 原样回传服务端 UTC 时间戳，不能经 Date 转换损失微秒精度。 */
  updatedAt: string
}

/** setup 时绑定统一鉴权入口；资料管理不另建角色判断或 CSRF 流程。 */
export function useSiteProfileApi() {
  const authState = useAuthState()
  const nuxtApp = useNuxtApp()
  const managementStore = useManagementStore(nuxtApp.$pinia)
  const portfolioStore = usePortfolioStore(nuxtApp.$pinia)

  async function readProfile(): Promise<SiteProfileResponse> {
    const profile = await authState.request<SiteProfileResponse>(
      PROFILE_PATHS.api,
      {},
      AUTH_ACCESS.OWNER,
      PROFILE_MESSAGES.loadFailed,
    )
    if (!profile) {
      throw new Error(PROFILE_MESSAGES.loadFailed)
    }
    return profile
  }

  function getProfile(force = false) {
    return authState.canAccess(AUTH_ACCESS.OWNER)
      ? managementStore.getProfile(readProfile, force)
      : readProfile()
  }

  async function updateProfile(body: UpdateProfileRequest): Promise<SiteProfileResponse> {
    const profile = await authState.request<SiteProfileResponse>(
      PROFILE_PATHS.api,
      { method: 'PATCH', body },
      AUTH_ACCESS.OWNER,
      PROFILE_MESSAGES.saveFailed,
    )
    if (!profile) {
      throw new Error(PROFILE_MESSAGES.saveFailed)
    }
    managementStore.acceptProfile(profile)
    portfolioStore.invalidateProfile()
    nuxtApp.runWithContext(() => clearNuxtData(PROFILE_PUBLIC_DATA_KEY))
    return profile
  }

  return { getProfile, updateProfile }
}
