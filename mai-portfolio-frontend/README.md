# Nuxt 前端

从本目录运行。安装 Node.js 24 和 [package.json](package.json) 指定的 pnpm 12.4.1，先用 `node -v`、`pnpm -v` 核对。[安装前检查](scripts/check-package-manager.mjs) 会拒绝其他包管理器。首次按 [.env.example](.env.example) 新建 `.env`，保留 `NUXT_BACKEND_URL=http://127.0.0.1:9333`，填入同一密钥对的 Base64 SPKI 公钥 `NUXT_PUBLIC_AUTH_RSA_PUBLIC_KEY`。密钥生成和后端初始化见[快速开始](../resources/quickstart.md)。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

访问 <http://127.0.0.1:3000/login>。安装后自动执行 `nuxt prepare` 生成类型和 ESLint 配置，已有依赖可用 `pnpm exec nuxt prepare` 重建。修改环境变量后重启开发服务。页面能打开但接口失败时，先检查 9333 的 `/api/v1/profile` 和 Nuxt 代理目标，再查浏览器 Origin、会话 Cookie 和写请求 CSRF。

## 代码检查

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm lint
pnpm lint app/components/blog/BlogTocTree.vue
pnpm lint:fix nuxt.config.ts
pnpm format nuxt.config.ts package.json
pnpm format .
pnpm format:check
node scripts/generate-shiki-languages.mjs
```

`node scripts/generate-shiki-languages.mjs` 在升级 `shiki` 后用于重新生成 `app/utils/markdown/code/shikiLanguageMetadata.ts` 纯语言元数据清单。

`lint` 默认检查整个前端，也接受文件路径做定向检查。`format` 必须指定目标路径：
日常传入本批文件，全部整改完成后使用 `.`。`format:check` 检查所有前端自有源码。

ESLint 使用 Nuxt 的项目感知 Flat Config，检查 JS、TypeScript 和 Vue 的代码质量，
强制花括号、多行代码块、每行至多一个语句，并禁止嵌套三元表达式。
Prettier 统一 100 字符目标行宽、两空格缩进、单引号、无分号、UTF-8/LF 编辑约定。
`eslint-config-prettier` 关闭冲突的排版规则，仅重新启用与 Prettier 一致的多行块要求。

不要通过忽略业务目录或关闭规则绕过存量问题。模块按批整改，尚未整改的全量检查错误
应保留并报告；全量检查失败不能写成通过。注释解释真实业务步骤、状态边界和性能取舍，
不为简单映射或 Getter 机械添加步骤。格式整改不改变 API 字段、权限、路由和业务流程。
