# 博客 Document 生命周期

当前只接入 UTF-8 Markdown。DOCX/PDF Parser 与历史回滚尚未启用。已发布文档可参与[知识同步和检索](../knowledge.md)。HTTP 契约见 [博客与 Document API](../api/blog-document.md)。

## 事实来源与边界

- `blog_post`：文章身份、固定 slug、公开状态、下载许可。
- `document`：文档身份及统一写修订 `revision`。
- `document_content`：最多一条 DRAFT、一条 PUBLISHED，正文仍是 Markdown。
- `document_resource`：当前内容的稳定 key、Asset、来源、状态及错误。
- `document_content_tag`：草稿/正式正文各自的 TOPIC、TECH 标签及名称快照。
- `media_asset`：真实文件名、类型、上传者和存储位置；文件字节在 OSS。
- `document_import_task`：同步导入来源、摘要、结果和问题记录；不承担异步调度。

正式正文和草稿始终保存 Markdown 与稳定资源引用。业务视图生成同域路径，媒体入口负责校验并流式读取私有存储。

## 1. 总览

```mermaid
flowchart LR
    input[Markdown / 编辑正文] --> prepare[解析与资源准备]
    prepare --> draft[唯一 DRAFT 槽位]
    draft -->|显式发布 / 替换旧正式正文| formal[PUBLISHED 槽位]
    formal --> visible[Blog 公开状态]
    draft --> relation[DocumentResource]
    formal --> relation
    relation --> asset[Asset 元数据]
    asset --> oss[私有 OSS]
    visible --> view[公开投影]
    view -->|同域路径| browser[浏览器]
    browser --> media[公开或私有媒体入口]
    media --> oss
```

## 2. 数据关系

```mermaid
erDiagram
    BLOG_POST ||--|| DOCUMENT : owns
    DOCUMENT ||--o{ DOCUMENT_CONTENT : "最多 DRAFT 与 PUBLISHED 各一条"
    DOCUMENT_CONTENT ||--o{ DOCUMENT_RESOURCE : references
    DOCUMENT_CONTENT ||--o{ DOCUMENT_CONTENT_TAG : selects
    MEDIA_ASSET o|--o{ DOCUMENT_RESOURCE : backs
    TAG ||--o{ DOCUMENT_CONTENT_TAG : snapshots
    DOCUMENT_IMPORT_TASK }o--o| DOCUMENT : "追踪历史定位"
```

## 3. 导入

Java 单实例在 Flyway 完成后、Web 容器接收请求前，由 `DocumentImportStartupRecovery` 执行一次条件更新。上一个进程留下的 `PROCESSING` 记录会转为 `INTERRUPTED`，记录结束时间和 `IMPORT_INTERRUPTED` 原因，并在日志中汇总数量。导入文件只在原同步请求期间可用，因此启动时只更新状态。已有终态保持原结果，管理端可据导入记录决定是否重新提交。

```mermaid
sequenceDiagram
    participant UI as 调用端
    participant B as BlogServiceImpl.importDocument
    participant T as DocumentImportTaskService
    participant P as DocumentParser
    participant R as DocumentResourceResolver
    participant D as DocumentService
    UI->>B: file / resources / remoteRightsConfirmed / requestId
    B->>T: begin（独立提交 PROCESSING）
    B->>T: recordSource（独立保存文件摘要）
    B->>P: parse
    B->>R: prepare（事务外处理资源）
    B->>D: create（短事务）
    B->>T: succeeded（与正文共同提交）
    B-->>UI: 草稿 + resourcesReady
    Note over B,T: 失败：业务回滚后 failed 独立提交；仅补偿本次新增且未绑定资源
```

## 4. 资源路径与复用

```mermaid
flowchart TD
    uri[Markdown 引用] --> classify{来源}
    classify -->|resource://key| old[同文档草稿优先、正式正文补充复用]
    classify -->|asset://id| ready[校验类型、用途、上传者与 READY]
    classify -->|相对路径| local[规范分隔符 / 引用解码 / 精确匹配上传清单]
    classify -->|data URI| inline[有界 Base64 解码]
    classify -->|网络图片| remote[授权 / DNS 与地址安全 / 重定向 / 共享超时预算]
    local --> upload[统一 Asset 校验与 OSS 上传]
    inline --> upload
    remote --> upload
    old --> normalized[resource://key 与资源状态]
    ready --> normalized
    upload --> normalized
    classify -->|普通网页链接| unchanged[保持原样]
```

## 5. 保存与状态动作

```mermaid
flowchart TD
    save[保存正文] --> prepare[事务外准备资源]
    prepare --> lock[事务内锁 Document / 校验 revision 与 requestId]
    lock --> asset[锁定 READY Asset / 校验引用]
    asset --> persist[更新唯一草稿的正文和资源]
    properties[保存属性] --> check[锁定同一文档并核对版本与请求]
    check -->|有变更| fields[更新属性和标签或设置]
    fields --> receipt
    persist --> receipt[revision 加一 / 保存重试摘要 / 共同提交]
    publish[发布已保存草稿] --> promote[同一身份锁内校验就绪 / 删除旧正式关系 / 提升草稿]
    down[下架] --> hide[只关闭公开入口]
    restore[恢复] --> show[只重新开放正式正文 / 不提升草稿]
    discard[丢弃草稿] --> keep[已有正式正文时删除草稿 / 正式正文不变]
    delete[整篇删除] --> guard[必须已下架 / 有正式正文时不得还有草稿]
    guard --> unlink[删除内容与关系及博客身份 / 保留共享 Asset]
```

## 6. 展示

```mermaid
sequenceDiagram
    participant UI as Nuxt
    participant B as BlogService
    participant D as DocumentService.read
    participant A as DocumentRenderer / AssetQueryService
    participant O as OSS
    UI->>B: 管理详情 / 公开 slug
    B->>D: 管理优先草稿；公开只读正式正文
    D-->>B: Markdown / 资源与标签 / contentId
    B->>A: resources（批量查询并按业务视图投影）
    B-->>UI: 稳定正文 + 临时 URL
    UI->>O: 浏览器直接请求资源
```

## 7. 导出

```mermaid
sequenceDiagram
    participant UI as 调用端
    participant B as BlogService.exportDocument
    participant E as DocumentExportService.prepare
    participant A as AssetFileService.openReady
    UI->>B: 已登录 / PUBLIC 或 MANAGE
    B->>B: OWNER 或公开状态 + 下载许可校验
    B->>E: 已授权当前 Document
    alt 未勾选资源或文章没有资源
        E-->>UI: 标题.md / 资源使用站点绝对链接
    else 勾选且包含资源
        E->>A: 按资源逐个打开并流式复制
        E-->>UI: 标题.zip / 标题.md + resources/原文件名
    end
```

关系图中的线表示业务关联，不表示物理外键。唯一约束和查询索引仍保留，关联校验和删除边界由 Service 与事务负责。

## 核心代码阅读顺序

从博客模块的 [BlogServiceImpl.java](../../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-blog/mai-portfolio-module-blog-service/src/main/java/dev/amai/portfolio/blog/service/impl/BlogServiceImpl.java) 进入文档模块的 [DocumentServiceImpl.java](../../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/main/java/dev/amai/portfolio/document/service/impl/DocumentServiceImpl.java)。逐文件导航见[导入全链路](../learning/document-import-lifecycle.md)。

| 类/方法 | 实际职责 |
| --- | --- |
| `BlogController` | HTTP 输入校验、权限声明、响应与流式导出接入 |
| `BlogServiceImpl.saveContent/importDocument/persistNew` | 操作者与标签校验、事务外资源准备、短事务提交和提交后投影 |
| `DocumentImportTaskServiceImpl.begin/recordSource/failed` | 独立事务保存来源/失败；不随正文回滚消失 |
| `DocumentImportTaskServiceImpl.succeeded` | 与 Blog、内容及关系同事务提交结果和资源问题 |
| `DocumentResourceResolver.prepare` | 校验正文、创建单次上下文、规范化引用、准备失败补偿 |
| `DocumentReferenceResolver.resolve` | 同类来源去重、稳定 key 和失败远程引用重试 |
| `DocumentResourceLoader.load/referencePath` | 来源识别、本地路径匹配、文件读取与统一上传调用 |
| `DocumentServiceImpl.beginWrite/persistDraft` | 身份行锁、修订检查、唯一草稿、资源/标签差量更新 |
| `DocumentServiceImpl.references` | 同文档正式资源补充、草稿优先的历史引用复用 |
| `BlogServiceImpl.transition/delete` | 发布、下架、恢复、丢弃草稿和整篇删除的业务边界 |
| `DocumentServiceImpl.publish/removeContent` | 原子提升草稿、清理旧关系；不物理删除共享文件 |
| `DocumentRenderer.resources/markdown` | 批量生成资源 URL，以及导出引用替换；不渲染或净化 HTML |
| `DocumentExportServiceImpl.prepare` | 选择 MD/ZIP、标题命名、平铺资源、流式输出 |

资源域的 `AssetQueryServiceImpl.lockReady` 在绑定事务内锁定 READY 元数据；`AssetFileServiceImpl.discardUnbound` 使用相同行锁，检查全部业务引用后才删除元数据，提交以后才清理 OSS。

## 路径与复用的关键细节

上传清单和正文引用都以 Markdown 所在目录为基准，例如正文写 `images/a.png`，上传资源名称也必须是 `images/a.png`。不会在服务器磁盘或用户电脑补找文件。

Windows 反斜杠会规范化；引用路径的百分号编码按引用边界解码，上传清单的文件名保留真实字符。绝对路径、目录越界、非法编码和重复路径明确报错，不按同名文件猜测。Base64 data URI 有独立大小与编码校验，真实图片仍经 Asset 解码/重编码；WebP 转为 PNG 后保留名称主体并纠正扩展名。

同一次准备按“资源类型 + 来源地址”去重；`resource://key` 只在当前文档的草稿和正式正文中复用；`asset://id` 校验上传者/用途后复用现有文件。重新导入同一目录不等于全局文件去重。

网络图片必须确认使用权，抓取经过 DNS、公网地址、重定向、容量和共享时间预算检查。普通网页链接原样保留。AST 替换保留未修改源码，代码块中的链接示例不参与归档；不递归解析附件中的 Markdown。

## 事务、并发与失败

1. 文件解析、远程抓取和 OSS 上传发生在数据库写事务之外。
2. 保存、发布、下架、恢复、丢弃草稿和删除共用 Document 身份行锁与 `revision`，过期请求返回 409。
3. 正文与属性[分别保存](../blog-editing.md)，共用修订号。公开正文直到发布才改变，下载许可保存后立即改变。
4. 发布校验已保存 slug、标题、正文和资源就绪，在同一事务中删除旧正式关系并提升草稿。恢复不提升草稿。
5. 单个资源失败允许保留草稿，返回 `resourcesReady=false` 和具体错误；不能发布，也不能宣称资源全部成功。
6. 整体失败只补偿本次新增且未绑定的资产。补偿持锁检查 Document、项目、账号头像和站点资料引用；不会误删共享资源。
7. PostgreSQL 回滚不会撤销 OSS。OSS 删除失败可能留下孤儿对象，仅安全记录日志；本轮没有引入后台回收器。
8. 内容已提交但管理资源投影失败时返回 `previewIssue`，不能提示重复保存。公开投影失败仍报错；实际存储故障由独立媒体请求报告。
9. `requestId` 及请求摘要保护创建/最近写操作的重试；不是无限期请求日志。导入使用独立任务记录避免同一请求重复导入。
10. 导入进程异常退出可能留下 PROCESSING；需要核查结果，不能自动认定成功。本轮不引入恢复调度器。

## 迁移与扩展范围

V8 迁移旧指针选中的正式正文与当前草稿，保留选中内容及资源的 ID、正文和状态；其他历史版本不进入运行态。删除旧 role/alt_text、指针及版本表前必须有完整外部备份。共享 Asset 不在迁移中删除。

新增格式应扩展 Parser，仍复用当前资源准备、保存和导出主流程。知识同步消费已发布的 Document 投影，不重新依赖原始文件。

图源码与本文同步维护于 [diagrams/document](diagrams/document/)；它们是同一说明的可编辑副本。

## 同域媒体读取与撤回

1. 业务投影批量读 READY 元数据。公开站点资料、项目和正式文章使用稳定的主键加 HMAC 校验码，管理视图、上传、资产详情和本人头像使用私有路径。路径不参与数据库存储或对象键计算。
2. Nginx 对规范公开路径去掉查询串及会话凭据。冷缓存查实时公开资格，再经 `openReady` 读取本地文件或私有 OSS。私有入口读取当前会话并校验上传者或 OWNER；查询结束后才打开对象，分段传输并关闭存储连接。
3. 正式槽变更、下架、L1 可见性变化及公开封面变更在原事务内收集受影响资产，提交成功后删扁平缓存项。只有草稿的写入不触及公开缓存。共享引用仍可在源站重新通过资格检查。
4. 纯 Markdown 将同域路径拼到可信配置的站点来源；ZIP 由服务端打开原件，并把正文引用改成包内相对地址。两种导出均先执行原有内容与下载授权。
