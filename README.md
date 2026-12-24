# 阿霾的个人作品集

个人网站与内容管理项目，包含公开资料、项目作品、账号管理与技术博客。正式内容由站长维护，不自动填入演示项目或测试笔记。

## 当前能力

- 网站资料、项目和标签展示与管理。
- 注册、登录、个人资料、头像与密码管理；账号共用认证体系，站长操作由 OWNER 权限控制。
- 博客 Markdown 导入、Document 草稿版本、显式发布、公开阅读及 Markdown/ZIP 导出。
- 统一 Asset 图片与附件上传；私有 OSS 签名 URL 由浏览器直接访问。
- Markdown 代码高亮、公式、Mermaid、目录与折叠阅读。
- 站点助手支持匿名与账号对话、流式恢复、规则回复、公开文章知识同步、混合检索与引用。

## 技术与目录

Nuxt 4、Nuxt UI、Tailwind CSS 4；Java 21、Spring Boot 4、Maven 模块化单体；PostgreSQL/Flyway、Redis/Redisson、Sa-Token 与 OSS。

| 目录 | 用途 |
| --- | --- |
| [mai-portfolio-frontend/](mai-portfolio-frontend/README.md) | 正式页面、组件、渲染及功能单元测试 |
| `mai-portfolio-backend/` | 后端业务、基础设施、数据库迁移及功能测试 |
| [resources/](resources/README.md) | 项目启动、使用、数据库和必要设计资料，随 Git 发布 |
| [mai-portfolio-ai-server/](mai-portfolio-ai-server/README.md) | Python 3.12 / FastAPI 内部服务，负责模型执行、MCP 调用和 pgvector 知识索引 |

## 第一次运行

1. [快速开始](resources/quickstart.md) 从两个空库开始，分别验证 AI、Spring 和 Nuxt，再用站长账号联调。
2. [按功能读代码](resources/README.md) 从一次编辑、提问、知识更新或模型调用追到存储与失败处理。
3. 改接口前核对[博客](resources/api/blog-document.md)与[聊天契约](resources/site-guide-chat-contract.md)，提交前读[开发规范](AGENTS.md)，部署另看 [2C4G 测试环境](deploy/test-4c4g/README.md)。

凭据、日志和构建产物不进入 Git。
