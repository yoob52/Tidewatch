# 工作流与状态机

## 1. 工单状态【已确认】

```mermaid
stateDiagram-v2
    [*] --> draft: 创建 / 导入
    draft --> ai_review: 提交预审
    ai_review --> human_review: 预审完成
    human_review --> ai_review: 修改后重新预审(可选)
    human_review --> finalized: 定稿(锁定+拆分)
    finalized --> developing: 开始开发
    developing --> acceptance: 全部子任务完成
    acceptance --> developing: 打回(附意见)
    acceptance --> done: 验收通过并合并
    finalized --> human_review: 发起变更(新版本)
    developing --> human_review: 发起变更(新版本)
    draft --> developing: Bug 快速通道
    done --> [*]
    draft --> cancelled
    human_review --> cancelled
    developing --> cancelled
```

| 状态 | 中文 | 含义 | 退出条件 |
| --- | --- | --- | --- |
| `draft` | 草稿 | 刚创建或导入，PRD 可随意编辑 | 提交预审；Bug 可直接开始开发 |
| `ai_review` | AI 预审中 | Agent 正在阅读 PRD 与项目代码，生成问题清单 | 预审运行结束（成功或失败均进入人工审核，失败时提示可重试） |
| `human_review` | 人工审核 | 处理问题清单、编辑 PRD、产生新版本 | 无"阻塞"级未处理问题时可定稿 |
| `finalized` | 已定稿 | PRD 锁定，子任务已拆分确认 | 点击"开始开发"或自动开始（设置项） |
| `developing` | 开发中 | 子任务按依赖顺序排队运行 | 所有子任务处于 `review`/`accepted` |
| `acceptance` | 验收中 | 人工看 Diff、跑测试、实际体验 | 通过 → 合并 → 完成；不通过 → 打回 |
| `done` | 已完成 | 代码已合并，worktree 可清理 | — |
| `cancelled` | 已取消 | 放弃 | 可恢复到取消前状态 |

## 2. 关键流转规则

1. **定稿前置条件**：所有 `blocker` 级问题必须处理（采纳、手动修改或标记忽略并写理由）；验收标准不为空。
2. **定稿动作**（原子操作）：锁定当前版本为 `finalized_version` → 运行"拆分"生成子任务建议 → 人工确认子任务 → 创建分支与 worktree。
3. **开发调度**：
   - 无依赖的子任务立即入队；
   - 混合需求中，FE 子任务依赖 BE 子任务的 `api_doc` 产物，BE 先跑；
   - 【建议】BE 子任务的 Prompt 被要求"先写 API 文档并提交，再实现"，系统检测到 API 文档文件出现即解锁 FE（无需等 BE 完全实现），从而前后端可并行。
4. **验收**：每个子任务独立验收，可以只打回其中一个。工单级"验收通过"要求所有子任务 `accepted`。
5. **打回**：填写意见（可在 Diff 行上评论）→ 子任务状态 `changes_requested` → 自动创建新的 Run，Prompt = 原任务 + 打回意见 + 行内评论；优先**恢复原 Agent 会话**（resume），失败则新开会话并附上一轮摘要。
6. **合并**：验收通过后，按设置执行 merge / squash 到目标分支；冲突时提示在 IDE 中解决，或派一个"解决冲突"Run。

## 3. Bug 快速通道【已确认】

```
draft ──(开始修复)──▶ developing ──▶ acceptance ──▶ done
```

- 跳过 `ai_review` 与 `human_review`，PRD 版本仍会保存（Bug 描述也有版本）。是否跳过由生效流程模板的 `skip_review` 策略决定，Bug 默认开启，见 [§7](#7-自定义工作流流程模板)。
- 【建议】可选"复现优先"模式：Agent 第一步先写一个能复现 Bug 的失败测试，再修复，使测试由红变绿作为验收证据。
- Bug 也可以手动送去 AI 预审（例如描述太模糊时）。

## 4. 子任务状态

```
pending ─▶ queued ─▶ running ─▶ review ─▶ accepted ─▶ merged
   ▲          │          │         │
blocked       │       failed/     changes_requested ─▶ queued
(等依赖)     cancelled  stopped
```

- `failed`（进程异常退出或测试失败）与 `stopped`（人工停止）都可"重试"或"恢复"。
- 自动测试失败时，可配置"自动修复 N 次"：把失败输出喂回 Agent 再跑，超过次数转人工。

## 5. 定稿后的变更【已确认】

- 定稿后 PRD 只读。需要改需求时点"发起变更"，填写变更原因。
- 系统基于定稿版本生成新草稿版本，工单回到 `human_review`（可选再次 AI 预审，仅审查变更部分）。
- 正在运行的子任务：提示用户选择"继续跑完"或"立即停止"。
- 再次定稿时，AI 对比新旧定稿版本生成**影响分析**：哪些子任务需要追加工作、哪些不受影响、是否需要新增子任务。已完成的子任务以"增量 Run"的形式在原 worktree 继续。

## 6. 自动化与触发器【建议】

| 触发 | 动作（可在设置中开关） |
| --- | --- |
| 预审完成 | Windows 通知"有 N 个问题待处理" |
| 定稿 | 自动开始开发 |
| BE 产出 API 文档 | 解锁 FE 子任务并入队 |
| 运行结束 | 自动跑测试；失败则自动修复（最多 N 次） |
| 全部子任务完成 | 工单进入验收，通知 |
| 合并完成 | 清理 worktree，归档运行日志 |

## 7. 自定义工作流（流程模板）

上面的状态机是固定的骨架；团队自己的规矩（谁签字、跑什么检查、AI 先过一遍）用**流程模板**挂到骨架上。代码在 `crates/tidewatch-core/src/store/workflows.rs`（存储与判定）和 `engine/ticket_flow.rs`（执行），界面是 设置 → 工作流 的时间线编辑器（`src/components/WorkflowEditor.tsx`）。

### 7.1 五个挂点（gate）

| 挂点 | 位置 | 拦住的动作 |
| --- | --- | --- |
| `before_review` | 草稿 → 预审 / 人工审核 | 送审 |
| `before_finalize` | 人工审核 → 已定稿 | 定稿（老数据里的 `finalized` 自动归一到这里） |
| `before_develop` | 已定稿 → 开发中 | 开始开发 |
| `before_merge` | 开发中 / 验收中，子任务合并前 | 合并子任务 |
| `before_done` | 验收中 → 已完成 | 完成工单（老数据里的 `done` 自动归一到这里） |

一个挂点上的环节全部通过后，对应动作才放行；没通过时界面和 API 都会说明是哪个环节卡住。每个挂点可单独设 `gate_modes`：`serial`（按顺序一个个过，默认）或 `parallel`（同时开跑，全部通过才放行）。一个模板最多 24 个环节。

### 7.2 三种环节

| 类型 | 配置 | 怎么算通过 |
| --- | --- | --- |
| 人工（`human`） | 检查清单、审批角色（`approver_role`） | 有权限的成员点「通过」，可填备注 |
| AI（`agent`） | 提示词、Agent / 模型 / Provider（不填则跟工单默认）、是否自动通过 | 以 `purpose=stage` 起一次只读 Run；输出最后一个非空行是 `VERDICT: PASS` 即通过、`VERDICT: BLOCK` 即驳回；没有结论或关闭了自动通过时，等人看完输出再点 |
| 命令（`command`） | 在项目目录里执行的命令、超时（`timeout_secs`） | 退出码 0 通过；非 0 或超时记为驳回，输出保存在环节上 |

环节状态：`pending` → `running` → `passed` / `rejected`，结果（`status`、`run_id`、`output`）写在 `ticket_stage` 上，并在工单时间线里记 `stage_started` / `stage_finished` / `stage_rejected`。应用重启时还在 `running` 的环节会被标成驳回，可以重跑。

**驳回**：任何环节都可以驳回并给理由，同时选择退回到哪一步（`draft` / `human_review` / `developing`）；退回点及之后挂点上的环节全部重置为待处理。

### 7.3 匹配与快照

- **匹配规则**：模板可按项目（`project_ids`）、工单类型（`ticket_types`）、标签（`labels`）、优先级（`priorities`）限定适用范围，空表示不限；同时命中多个时取数值 `priority` 最高的，相同取先建的。
- **手动指定**：新建工单时可直接选模板（界面会预先显示按规则会命中哪个），工单侧栏也能改；离开草稿后只有 owner 能改。
- **快照**：工单创建（或手动换模板）时，命中的模板被整份写进 `ticket.workflow_snapshot_json`，同时记下 `workflow_id`。之后改模板只影响新工单，进行中的工单按自己的快照走，不会突然多出或少掉环节。

### 7.4 策略覆盖

模板可以覆盖这些全局设置，不填（`null`）就跟随全局：

| 策略 | 作用 |
| --- | --- |
| `skip_review` | 草稿直接进开发（Bug 快速通道就是靠它） |
| `auto_develop` | 定稿后自动开始开发 |
| `auto_cross_review` | 子任务完成后自动让另一个 Agent 做代码审查 |
| `auto_done` | 子任务全部合并后自动完成工单 |
| `default_permission` | 子任务默认权限档位 |
| `default_agent` | 子任务默认 Agent |

工单实际生效的配置由 `workflows::effective()` 计算：快照里的策略优先，其次全局设置。

### 7.5 预置模板

设置 → 工作流 里可以一键加入三个预置模板，再按需改：

- **标准需求流**（需求类工单）：定稿前「设计评审」（人工 + 检查清单），开发前「拆分复核」（人工）。
- **Bug/热修复快速流**（Bug 工单）：跳过审核、定稿后自动开发，完成前「修复确认」（人工，驳回退回开发中）。
- **核心模块强审流**（标签 `core` / `security`）：定稿前「架构评审」与「安全评审」并行（owner 审批），合并前「AI 安全审查」（AI 环节，可自动通过），完成前「发布审批」；开启自动交叉审查、关闭自动开发。

模板可复制、停用、删除；停用或删除不影响已经拿到快照的工单。REST 与 MCP 也能读写模板和操作环节，见 [本地 API](../04-architecture/local-api.md)。
