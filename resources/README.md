# 维护地图

第一次运行从[快速开始](quickstart.md)进入。前端依赖与检查见 [Nuxt](../mai-portfolio-frontend/README.md)，Java 入口见 [PortfolioApplication.java](../mai-portfolio-backend/mai-portfolio-launch/src/main/java/dev/amai/portfolio/PortfolioApplication.java)，AI 环境与迁移见 [FastAPI](../mai-portfolio-ai-server/README.md)。遇到库名、表或版本问题先核对[数据库初始化](database/README.md)。

## 从一次操作读代码

| 想追踪的行为 | 先读 | 再核对 |
| --- | --- | --- |
| 修改正文、保存属性、发生冲突或发布 | [编辑到发布](blog-editing.md) | [博客与 Document API](api/blog-document.md)、[编辑器](markdown-editor.md) |
| 选本地 Markdown 和图片、导出 ZIP | [导入速读](learning/document-import-quick-guide.md) → [完整导入案例](learning/document-import-lifecycle.md) | [导入导出架构](architecture/document-import-export.md)、[图源](architecture/diagrams/document/) |
| 访客提问、额度拦截、断流与刷新 | [站点助手](homepage-agent.md) | [聊天契约](site-guide-chat-contract.md)、[联调与配置](site-guide-ai-local.md) |
| 发布后知识更新、引用展示 | [同步、检索与签发](knowledge.md) | [两库数据归属](database/site-guide-schema.md) |
| 模型选择、调用工具、回答中断 | [模型执行](model-execution.md) | [AI 服务](../mai-portfolio-ai-server/README.md) |
| 登录、授权与接口限流 | [认证流程](architecture/authentication-flow.md) | [站点授权](site-authorization.md)、[限流](rate-limiting.md) |

## 修改与交付

1. 修改前看[项目约束](../AGENTS.md)、[前端结构](frontend-structure.md)、[前端规范](../docs/development/frontend-coding-style.md)和[后端规范](../docs/development/coding-style.md)。跨端先核对上表契约和[共享样例](contracts/)。
2. 用各链路末尾的定向检查定位问题，再对照[验收基线](../docs/acceptance/README.md)、[协作规范](../docs/development/agent-collaboration.md)和[分级验证](../docs/development/git-workflow.md)决定验证范围。
3. 测试部署另读 [2C4G 测试部署说明](../deploy/test-4c4g/README.md)，本地开发参数不能直接作为公网配置。
