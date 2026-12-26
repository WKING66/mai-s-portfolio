# 从编辑到发布

一次保存有两个可观察结果。站长读到新修订号，访客仍读上次发布的正文。排障时同时打开管理详情和匿名阅读页，先分清读的是哪个槽位。接口参数见[博客与 Document 契约](api/blog-document.md)。

```mermaid
flowchart TD
  A[编辑会话] --> B{保存范围}
  B -->|正文| C[上传待绑定文件并提交 Markdown]
  B -->|属性| D[提交完整属性表单]
  C --> E{已有文章}
  D --> E
  E -->|否| F[创建文章和草稿]
  E -->|是| G{锁定 Document 核对请求和版本}
  G -->|同一写入重放| H[返回已保存结果]
  G -->|冲突| I[409 保留输入并阻止覆盖]
  G -->|允许写| J[更新对应范围]
  J --> H
  F --> H
  H --> K{确认操作}
  K -->|发布| L[草稿升为正式内容]
  K -->|下架或恢复| M[改变正式内容可见性]
  L --> N[登记知识同步]
  M --> N
```

## 输入如何变成草稿

1. [BlogEditor.vue](../mai-portfolio-frontend/app/components/blog/BlogEditor.vue) 的 `installSession` 将文章和编辑文档交给 [ImmersiveWorkbench.client.vue](../mai-portfolio-frontend/app/components/editor/ImmersiveWorkbench.client.vue)。`saveDraft` 走 `canvas.saved.save()`，属性面板调用 `props.persistence.saveProperties`。编辑状态属于当前会话，`received` 接收服务端结果。不要用属性响应替换用户还在编辑的正文。
2. 图片或附件由 [canvasResources.ts](../mai-portfolio-frontend/app/utils/editor/session/canvasResources.ts) 管理。`BlogEditor.createSessionResources` 通过 `POST /api/v1/assets` 上传 IMAGE 或 ATTACHMENT，取得 Asset ID 后检查会话代次，再交回稳定引用。`media_asset` 记录元数据，私有 OSS 存字节。[DocumentResourceResolver.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/main/java/dev/amai/portfolio/document/component/DocumentResourceResolver.java) 的 `prepare` 处理正文引用，[DocumentRenderer.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/main/java/dev/amai/portfolio/document/component/DocumentRenderer.java) 的 `resources` 返回展示信息。预览通过同源媒体路径加载。排障先看管理详情里的 `document_resource` 对应资源状态，再检查媒体响应及底层对象。文件已上传不代表草稿已绑定。[文件夹导入与补偿](learning/document-import-lifecycle.md)另有说明。
3. [blogPersistence.ts](../mai-portfolio-frontend/app/utils/editor/session/blogPersistence.ts) 的 `createBlogPersistence` 通过 `serial` 排队，两种保存和状态操作共享最近确认的 `revision`。`confirmPending` 先用原请求确认结果未明的保存，相同指纹无需再写。新文章两条路径都走 `POST /api/v1/blogs`，先存属性会以空正文创建。已有文章经 [blogs.ts](../mai-portfolio-frontend/app/api/blogs.ts) 分发到 [BlogController.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-blog/mai-portfolio-module-blog-service/src/main/java/dev/amai/portfolio/blog/controller/BlogController.java)。

| 已有文章 | Java 落点和影响 |
| --- | --- |
| `PATCH /api/v1/blogs/{id}` | [BlogServiceImpl.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-blog/mai-portfolio-module-blog-service/src/main/java/dev/amai/portfolio/blog/service/impl/BlogServiceImpl.java) 的 `saveContent` 准备 Markdown 与资源，事务内复核版本，只改草稿正文和资源 |
| `PATCH /api/v1/blogs/{id}/properties` | `saveProperties` 保存标题、摘要、标签等完整属性，不重传正文。下载开关立即生效。无实际变更不推进修订号，知识选项需单独考虑 |

## 冲突与可见性

[DocumentServiceImpl.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/main/java/dev/amai/portfolio/document/service/impl/DocumentServiceImpl.java) 的 `beginWrite` 锁定 `document` 身份行，先比较最近请求 ID 与内容指纹。同 ID 同内容可重放，换内容会冲突。新请求比较 `revision`，相当于在锁内做 CAS，防止旧页面覆盖新稿。正文、属性和发布动作共用这条边界。`blog_post` 保存博客身份及发布信息，`document_content` 区分草稿与正式槽位，资源与标签随内容关联。

`BlogEditor.confirmPublication` 在仍有未保存修改或正在保存时退出。确认后调用 `transition`，使用 `POST /api/v1/blogs/{id}/publish` 提升已存草稿，替换旧正式内容。`/unpublish` 隐藏正式内容，`/restore` 恢复最近正式内容，二者均不发布新稿。`changePublication` 更新发布和索引选项并[登记知识同步](knowledge.md)。访客通过 `GET /api/v1/blogs/by-slug/{slug}` 读正式投影。

## 排障演练 · 两个标签页保存同一篇文章

在 A 和 B 读同一修订号。A 实际修改标题并保存，B 再保存旧正文。检查 B 的 PATCH 是否携带旧 `revision`，对照 A 的响应和 `GET /api/v1/blogs/{id}`。若为 `409 DOCUMENT_REVISION_CONFLICT`，`blogPersistence.failed` 会保留输入、锁住后续写并尝试读取最新稿，读失败也不解除保护。先复制本地改动，重新读取，人工合并后再保存。`BLOG_SLUG_CONFLICT` 则先改 slug。不要只替换版本号重发。

若同一页面连续保存也发生冲突，检查 `serial`、`accept` 和回包的修订号。若跨页面旧稿写入成功，检查 `beginWrite` 与事务范围。后端回归见 [DocumentPartialWriteTest.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/test/java/dev/amai/portfolio/document/service/impl/DocumentPartialWriteTest.java) 的 `staleRevisionHasDedicatedCodeBeforeAnyContentWrite`，该用例验证旧修订号在正文写入前触发 `DOCUMENT_REVISION_CONFLICT`。前端目录运行 `pnpm test tests/unit/blog/blogPersistence.test.ts`，再按上面步骤验证真实 409 和匿名页。

## 保存与资源修复

`BlogEditor.vue` 持有本次会话的资源清单和新上传附件。`resourceRecovery.ts` 从当前画布定位失败引用，点击清单行可跳转，由 `ResourceRepair.vue` 重传、修改路径、移除图片或取消链接。修复通过编辑器原生撤销和重做回退，不在通知中另设撤销操作。附件浮层展示文件名并用原生链接下载。撤销只改变正文引用，不删除已上传文件，以便重做并保护其他版本的引用。独立上传后未绑定的文件不属于保存期间新建资源的失败补偿范围。修复作为一次可撤销的正文修改，仍走手动保存或空闲自动保存。没有独立的资源重试请求，查看清单不会提交正文。

`blogPersistence.ts` 将提交快照与同次响应交给 `canvasResources.ts`。新上传的 asset ID 映射至稳定 key，图片和附件分别按前后正文的引用顺序和对应类型清单配对，数量不一致时跳过该类配对，不能用可能脱敏的来源反推原 URL。归一化只作用于仍匹配的引用，不入撤销栈。会话保留已移出正文的失败记录，供撤销后重新定位，重新装载则以服务器清单为准。编辑浮层、预览和公开阅读均通过当前清单解析 READY 资源，不能用任意资产编号构造下载地址。
