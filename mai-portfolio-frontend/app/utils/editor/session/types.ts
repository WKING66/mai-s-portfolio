import type { ResourceBinding } from '../../../api/blogs'
import type { JSONContent } from '@tiptap/core'
import type { KnowledgeVisibilityCode } from '../../../api/knowledgeAdmin'
import type { createCanvasResources } from './canvasResources'

export interface CanvasSaveAdapter<T> {
  save(snapshot: T): Promise<void> | Promise<'unchanged' | undefined>
}
export interface CanvasMetadata {
  title: string
  slug: string
  summary: string
  allowDownload: boolean
  remoteRightsConfirmed: boolean
  tagIds?: number[]
  visibilityLevel?: KnowledgeVisibilityCode
  aiIndexEnabled?: boolean
  purgeVectorPayload?: boolean
}
export interface CanvasSaveSnapshot {
  document: JSONContent
  metadata: CanvasMetadata
  markdown?: string
  resourceBindings?: ResourceBinding[]
}

export interface CanvasPersistence {
  adapter: CanvasSaveAdapter<CanvasSaveSnapshot>
  resources: ReturnType<typeof createCanvasResources>
  saveProperties: (metadata: CanvasMetadata) => Promise<void>
}
