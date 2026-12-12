---
name: mai-pr-review
description: mai-portfolio 功能差异的统一独立审查标准，适用于首次审查和 Blocker、High 修复复核。
---

# 独立审查

Claude、GPT、Gemini 及其他审查模型均用本标准。本项目审查以本技能为准，优先于模型惯例及外部 `review`、`code-review`、`desktop-review` 等通用审查技能。

- 首审读取 PR 差异及直接关联的调用方、契约和测试。Blocker 或 High 定向复核只检查原发现、`git diff <prev_sha>..HEAD` 及解释该增量所必需的直接调用方。
- 按 [mai-pr-gate](../mai-pr-gate/SKILL.md) 的 PASS 和《验证证据表》核对交付 SHA 与覆盖范围。验证缺口写入发现，交实现者补齐。审查期间禁止运行编译、lint、测试、构建或 Docker 命令。格式、导入、Tab、圈复杂度棘轮、HTTP 状态常量、测试跳跑标记等已由门禁覆盖的检查不重复审核。
- 以单机 4C4G、单实例后端和 AI 服务、宿主机数据库与缓存、公开文章 < 100、向量切块 < 5000、单站长且后台操作零并发、访客常态并发问答 < 20 为判断基线。多实例缓存脑裂、同一站长毫秒级竞争补偿和范围外的合成 Unicode 边界属于非目标。

## 五项必查

每项给出至少一处 `file:line`、可验证的事实和结论。通过项也给证据，未能确认的情况写明缺少的证据。提出缺陷时附触发条件和可观察的影响。

| 检查 | 证据要求 |
| --- | --- |
| 契约一致性（Contract Consistency） | 核对实际调用方与生产契约中的入口、输入、输出和业务语义 |
| 真实高频路径与降级（Real Paths & Fail-Open） | 走查正常操作与真实依赖失败，核对恢复、提示和继续操作的路径 |
| 安全与数据边界（Security & Data Boundaries） | 核对越权、已下架或私有内容泄漏、核心数据损坏三类严格 Fail-Closed 及相关事务和副作用 |
| 设计克制与非目标（Design Restraint & Non-Goals） | 将新增状态、缓存、重试或同步机制与真实规模和维护者授权对应起来 |
| 测试真实性（Test Authenticity / Anti-Reward-Hacking） | 核对生产入口和结果断言、删测审计、是否如实区分真实链路与替身。针对 `dev` 的纯前端 PR 用相应单元或组件测试、lint、类型检查、构建及适用的视觉验收，禁止硬性要求启动真实后端跑 E2E。涉及数据库或 Redis 的后端或全栈改动核对真实集成证据 |

## 严重程度与裁决

| 等级 | 可观察的影响 |
| --- | --- |
| Blocker | 越权、私有内容泄漏、核心数据损坏、核心路径不可用或其他必须停止合入的破坏 |
| High | 真实常见路径显著回归、破坏对外契约，或存在影响核心交付的验证缺口 |
| Medium | 有明确复现条件和局部影响，原实现者可修复并自验 |
| Low | 有证据的低影响维护性改进 |

结论使用 `PASS`（0 项 Blocker、0 项 High）或 `CHANGES_REQUESTED`（至少 1 项 Blocker 或 High）。

Hub（Team Lead）逐项根据项目规模、维护者明确的非目标及 PR 范围裁决。记录并驳回越界或吹毛求疵的发现。成立的问题交原实现者，Medium 和 Low 修复由实现者验证，Blocker 和 High 按 [Git 工作流](../../../docs/development/git-workflow.md#交付前独立审核)定向复核。
