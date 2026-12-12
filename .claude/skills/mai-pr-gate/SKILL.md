---
name: mai-pr-gate
description: 提交独立审查前、返工提交后或开任何 mai-portfolio PR 前，运行确定性门禁并整理验证证据。
---

# Pre-PR 门禁

实现者在提交独立审查前、每次返工提交后和开任何 PR 前，对待交付的提交运行门禁。三次触发对应同一 SHA 且验证条件一致时可复用结果。检查 AI 服务时使用项目的 Python 3.12。

```bash
python .github/scripts/pre_pr_gate.py
python .github/scripts/pre_pr_gate.py --base origin/dev --head HEAD
```

Windows PowerShell 先为当前进程设置 Node 24，再运行同一命令。

```powershell
$env:PATH = "F:\data\ai\mai-portfolio-test-env\node24\bin;$env:PATH"
python .github/scripts/pre_pr_gate.py
```

不运行 `nvm`。编辑中用以下命令检查实际暂存或已跟踪差异。快速模式只运行 Git 和 Python 标准库检查，使用它时在证据表标明 lint 未覆盖的范围。

```bash
python .github/scripts/pre_pr_gate.py --staged
python .github/scripts/pre_pr_gate.py --working-tree
python .github/scripts/pre_pr_gate.py --skip-linters origin/dev HEAD
```

| 范围 | 自动检查 |
| --- | --- |
| Git 与测试 | 差异空白和冲突标记、新增无条件跳跑或聚焦标记。删测和受保护路径变更提示 PR 正文填写 `## 删测与验收变更审计` |
| 私有内容 | 私有路径、非模板环境文件及新增的高置信度凭据字面量 |
| Java 生产代码 | LF、缩进 Tab、圈复杂度棘轮、单行 Stream 调用链、`var` 配菱形构造或 `null`、record 组件布局及新增 Controller 映射的 `@Operation` |
| Python AI 服务 | 生产函数圈复杂度棘轮，按 Ruff C901 计数。完整模式另跑 Ruff |
| 前端 | 界面层状态比较使用 `app/api/` 常量。完整模式另跑变更文件 ESLint 和生产文件圈复杂度棘轮 |

新增或升高的方法圈复杂度不得超过 8。已超限的老方法可保持或降低。门禁比较与改动行相交的方法体，报告基线和当前计数。前端 CI 用 `--frontend-complexity-only` 运行同一棘轮。

- 按 `path:line [RULE_ID]` 修复受影响的代码，复跑相同范围。凭据移出提交，审计提示按实际删改和受保护路径填写。确需豁免时，Java/前端在声明行加 `// pr-gate: allow-complexity`，Python 用 `# pr-gate: allow-complexity`，并说明实际业务原因。
- 按 [Git 工作流的验证分级](../../../docs/development/git-workflow.md#最小充分验证)补齐行为验证。把门禁结果和《验证证据表》随差异交给 [mai-pr-review](../mai-pr-review/SKILL.md)。

## 验证证据表

填写精确基线、HEAD SHA 和验证等级。每项记录实际命令或操作、结果，以及测试替身、真实依赖或未验证范围。

| 检查 | 命令或操作 | 结果与覆盖边界 |
| --- | --- | --- |
| Pre-PR 门禁 | 填写命令及模式 | PASS 或失败原因 |
| 关联测试与构建 | 填写适用检查 | 真实生产入口、替身与失败路径 |
| 真实链路或视觉验收 | 填写适用场景 | 真实环境、观察结果或未覆盖原因 |
