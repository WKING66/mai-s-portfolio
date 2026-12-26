<script setup lang="ts">
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/vue-3'
import BlogImage from '../blog/BlogImage.vue'
import { CANVAS_RESOURCE_PREVIEW } from '../../utils/editor/session/canvasResources'
import { BLOG_RESOURCES } from '../../utils/blog/resources'
import { repairImage } from '../../utils/editor/session/resourceRecovery'
const resources = inject(BLOG_RESOURCES)
const props = defineProps<NodeViewProps>()
const localPreview = inject(CANVAS_RESOURCE_PREVIEW, undefined)
const previewSource = computed(() => localPreview?.(String(props.node.attrs.src)))
const failure = computed(() =>
  resources?.value.find(
    (r) => r.status !== 'READY' && 'resource://' + r.key === props.node.attrs.src,
  ),
)
function apply(url?: string) {
  const position = props.getPos()
  return position !== undefined && repairImage(props.editor, position, url)
}
</script>
<template>
  <NodeViewWrapper
    as="span"
    class="editor-image"
    :class="{ 'is-selected': selected }"
    :data-editor-image-ref="node.attrs.src"
    :data-editor-image-alt="node.attrs.alt"
    :title="node.attrs.title"
    contenteditable="false"
  >
    <ProseImg
      v-if="previewSource"
      :src="previewSource"
      :alt="node.attrs.alt || ''"
      :title="node.attrs.title"
      :zoom="false"
      loading="lazy"
      decoding="async"
    />
    <EditorResourceRepair
      v-else-if="failure"
      :key="failure.key"
      :resource="failure"
      :editor="editor"
      image
      :apply="apply"
    />
    <BlogImage v-else :src="node.attrs.src" :alt="node.attrs.alt" :title="node.attrs.title" />
  </NodeViewWrapper>
</template>
<style scoped>
.editor-image {
  display: inline-block;
  /* ProseImg 的宽度为 100%；SVG 无固有尺寸时不能让外层 shrink-to-fit 收缩到 0。 */
  width: 100%;
  max-width: 100%;
  vertical-align: middle;
}
.is-selected {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}
</style>
