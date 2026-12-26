<script setup lang="ts">
import { CANVAS_RESOURCE_NORMALIZATION } from '../../utils/editor/session/canvasResources'
import type { Editor } from '@tiptap/core'
import type { DocumentResource } from '../../api/blogs'
import { REPAIR_UPLOAD, validRepairPath } from '../../utils/editor/session/resourceRecovery'

const props = defineProps<{
  editor: Editor
  resource: DocumentResource
  image?: boolean
  apply: (url?: string) => boolean
}>()
const upload = inject(REPAIR_UPLOAD)!
const toast = useToast()
const picking = useTemplateRef<HTMLInputElement>('picking')
const input = useTemplateRef<HTMLInputElement>('input')
const editing = ref(false)
const busy = ref(false)
const path = ref('')
const error = ref('')
let disposed = false
onBeforeUnmount(() => {
  disposed = true
})
function edit(value: boolean) {
  error.value = ''
  editing.value = value
  path.value = props.resource.originalUri ?? ''
  if (value) {
    void nextTick(() => input.value?.focus())
  }
}
function commit(url?: string) {
  const editor = props.editor
  if (!editor.isEditable || !props.apply(url)) {
    error.value = '无法修改当前位置，请重试。'
    return
  }
  editor.view.focus()
  const removed = props.image ? '已移除图片' : '已取消链接'
  // 下一次正文编辑后撤掉过期入口，避免误撤新输入；保存归一化不改变历史。
  function expire() {
    editor.off('update', changed)
    editor.off('destroy', expire)
    toast.remove(notice.id)
  }
  function changed({ transaction }: import('@tiptap/core').EditorEvents['update']) {
    if (!transaction.getMeta(CANVAS_RESOURCE_NORMALIZATION)) {
      expire()
    }
  }
  editor.on('update', changed)
  editor.on('destroy', expire)
  const notice = toast.add({
    title: url ? '已更新资源' : removed,
    actions: [
      {
        label: '撤销',
        onClick: () => {
          if (!editor.isDestroyed) {
            editor.commands.undo()
          }
        },
      },
    ],
  })
}
function save() {
  const url = path.value.trim()
  if (validRepairPath(url)) {
    commit(url)
  } else {
    error.value = '请输入完整的 HTTP(S) 地址，站内地址也需包含域名。'
  }
}
async function replace() {
  const file = picking.value?.files?.[0]
  if (!file) {
    return
  }
  picking.value!.value = ''
  error.value = ''
  busy.value = true
  try {
    const url = await upload(file, props.image)
    if (!disposed) {
      commit(url)
    }
  } catch {
    error.value = '上传失败，请重试。'
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <span
    data-editor-controls
    class="flex flex-col gap-2 rounded-lg bg-warning/10 p-3 text-sm text-default"
  >
    <span class="flex flex-wrap items-center gap-1 text-warning">
      <UIcon name="i-lucide-triangle-alert" />资源加载失败，无法自动转存
      <code class="text-xs">ResourceLoadException</code>
    </span>
    <span class="truncate font-mono text-xs" :title="resource.originalUri ?? resource.key">{{
      resource.originalUri || resource.key
    }}</span>
    <span v-if="editing" class="flex flex-wrap items-center gap-1">
      <input
        ref="input"
        v-model="path"
        class="min-w-0 flex-1 rounded border border-default p-1"
        aria-label="资源路径"
        placeholder="https://example.com/..."
        @keydown.enter.prevent.stop="save"
        @keydown.esc.prevent.stop="edit(false)"
      />
      <UButton size="xs" @click="save">保存路径</UButton>
      <UButton size="xs" variant="ghost" @click="edit(false)">取消</UButton>
    </span>
    <span v-else class="flex flex-wrap gap-1">
      <input
        ref="picking"
        hidden
        type="file"
        :accept="image ? 'image/*' : undefined"
        @change="replace"
      />
      <UButton size="xs" :loading="busy" @click="picking?.click()">重新上传</UButton>
      <UButton size="xs" variant="soft" :disabled="busy" @click="edit(true)">修改路径</UButton>
      <UButton size="xs" variant="ghost" color="error" :disabled="busy" @click="commit()">{{
        image ? '移除图片' : '取消链接'
      }}</UButton>
    </span>
    <span v-if="error" role="alert" class="text-error">{{ error }}</span>
  </span>
</template>
