import { defineStore } from 'pinia'
import type { SiteProfileResponse } from '../api/profile'
import type { ApiResponse } from '../api/types'

/** 浏览器内跨页复用站点资料；首次 SSR 数据由 Nuxt payload 直接交接。 */
export const usePortfolioStore = defineStore('portfolio', {
  state: () => ({
    profile: null as ApiResponse<SiteProfileResponse> | null,
    profileRevision: 0,
  }),
  actions: {
    // 资料更新后清空公开快照，世代使先前发出的读取不能回填。
    invalidateProfile() {
      this.profileRevision += 1
      this.profile = null
    },
  },
})
