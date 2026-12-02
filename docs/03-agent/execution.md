# 执行、隔离与观测

## 1. 工作区隔离【已确认】

- **每个子任务一个分支 + 一个 git worktree**：
  - 分支：`tw/<ticket-key>-<kind>`，从项目目标分支（默认 `main`/`master`，可配置）的最新提交切出。
  - worktree 路径：`<工作区>/worktrees/<project>/<ticket-key>-<kind>`（放在项目目录之外，避免被项目工具扫描）。
- 用户日常开发的主目录不受 Agent 影响。
- Bug 工单同样使用 worktree。
- 依赖安装：worktree 首次创建后执行项目的"准备命令"（如 `pnpm install`）。【建议】对 Node 项目优先 pnpm 以共享依赖存储，减少磁盘占用。
- 非 git 项目：退化为复制目录快照（P1），并提示用户初始化 git。

## 2. 调度与并发【已确认】

- 全局并发上限（默认 2），可按 Agent / Provider 单独设上限（应对 API 限流）。
- 队列排序：工单优先级 → 入队时间；依赖未满足的子任务为 `blocked`，不占队列。
- 同一 worktree 同一时间只允许一个 Run。
- 【建议】资源保护：本机 CPU / 内存过高时暂停出队。

## 3. 一次 Run 的生命周期

```
准备 ─▶ 组装 Prompt ─▶ 启动进程 ─▶ 流式解析 ─▶ 进程结束
                                            │
              ┌─────────────────────────────┘
              ▼
   收集 git diff / 提交 ─▶ 自动测试 ─▶ (失败且可自动修复? ─▶ 新 Run) ─▶ 进入 review
```

1. **准备**：确认 worktree 干净或处于上一轮状态；记录起始 commit。
2. **组装 Prompt**：见 [prompt-context.md](prompt-context.md)。
3. **启动**：适配器生成命令，注入 Provider 环境，写入 Run 记录。
4. **流式解析**：事件写入数据库与原始日志文件，推送到前端。
5. **结束后**：
   - 若 Agent 未提交，观澜自动 `git add -A && git commit -m "tw(<key>): run #<n>"`，保证每轮一个提交，便于回滚；
   - 计算 Diff 统计；
   - 运行自动测试。

【建议】Agent 进程结束与 Run 结束分开：进程结束后进入"收尾中"（检查点、Diff、提交、测试），Agent 耗时与收尾耗时分别统计；Run 内可有多次 Attempt，见 [Agent 管理 §4](agent-management.md)。

## 4. 可观测性【已确认】

| 维度 | 内容 |
| --- | --- |
| 实时日志 | 结构化时间线：消息、工具调用（可折叠）、命令输出、文件修改；支持"原始 JSON"视图。事件在引擎里缓冲，满 32 条或 100 ms 批量写库（`engine/events.rs`），Run 结束和退出前会先刷盘；界面虚拟滚动 |
| 状态 | 排队 / 运行中 / 等待测试 / 完成 / 失败 / 已停止；当前在做什么（最近一次工具调用） |
| 耗时 | 总耗时、各阶段耗时 |
| Token 与费用 | 输入 / 输出 / 缓存 Token；Agent 上报的费用，或按 Provider 价格估算 |
| 文件改动 | 实时改动文件列表 |
| 控制 | 停止、恢复、重试、追加指令（运行中按能力分为引导 / 打断重开 / 排队；已结束的以 resume + 新 Prompt 开新一轮，见 [Agent 管理 §6](agent-management.md)） |

### 预算与护栏【建议】
- 每个 Run 可设上限：最长时间、最大费用 / Token；超出自动停止并通知。
- "卡住"检测：N 分钟无事件输出时提醒。
- 危险命令提示：日志中出现 `rm -rf`、`git push --force`、数据库删除等命令时高亮。

## 5. 自动测试【已确认】

- 项目上下文卡片中配置：`lint`、`test`、`build`、`typecheck` 命令，可分别开关。
- Run 结束后在 worktree 中依次执行，输出与退出码记录为测试报告。
- 失败时可"自动修复"：把失败输出摘要作为新 Prompt 继续该会话，最多 N 次（默认 2）。
- 【建议】前端项目可选启动 dev server 并给出本地地址，便于人工验收时一键打开。

## 6. 权限策略

| 档位 | 含义 | Claude Code | Codex |
| --- | --- | --- | --- |
| `read_only` | 只读，用于预审、分析 | `--permission-mode plan` / 只读工具 | `--sandbox read-only` |
| `workspace_write` | 可改 worktree，命令受限 | `acceptEdits` + `--allowedTools` 白名单 | `--sandbox workspace-write` |
| `full_auto` | 完全自动（需显式开启） | `bypassPermissions` | `--full-auto` / `danger-full-access` |

默认：预审 `read_only`，开发 `workspace_write`。命令白名单来自项目卡片中的测试 / 构建命令。

【建议】交互通道上线后增加 `supervised`（逐项审批）；只提供 Agent 原生能执行的档位，派生 / 委派的 Run 不得提权，见 [Agent 管理 §9](agent-management.md)。

## 7. Review 与合并【已确认】

- **Diff 视图**：相对起始分支的完整 Diff；按 Run 查看增量 Diff；文件树 + 并排对比；支持行内评论（打回时作为意见）。
- **辅助信息**：测试报告、Agent 最终总结、改动统计、费用。
- 【建议】**AI 交叉 Review**（P1）：用另一个 Agent / 模型以只读模式审查 Diff，输出问题列表，供人参考。
- **操作**：
  - 通过 → 子任务 `accepted`；工单全部通过后合并；
  - 打回 → 写意见 → 新 Run；
  - 在 IDE 中打开 worktree 手动修改，观澜检测到新提交后纳入 Diff；
  - 回滚到某次 Run 之前的提交。
- **合并**：`merge --no-ff` 或 `squash`，提交信息自动生成（含工单号与标题）；可选推送并用 `gh pr create` 开 PR（P1）。
- **清理**：合并后删除 worktree，分支按设置保留或删除；运行日志归档保留。

## 8. 多 Agent 同题对比（M4 实现现状）

同一个子任务交给几个 Agent 各做一遍，人比较后采用一个。

- 在还没开始过的子任务上点「多 Agent 对比…」，另选 1 到 3 个候选（Agent、Provider、模型）。
- 每个候选是一个新的子任务：说明、验收标准、权限、依赖照抄原任务，有自己的 worktree 和分支，互不影响；和原任务一起入队，受并发上限约束。
- 子任务页上并排显示每个候选的状态、改动行数、自动检查结果、耗时和费用；每个候选的 Diff 在验收页里看。
- 「采用这个结果」：同组其余的候选取消（worktree 删掉，分支留着），依赖它们的子任务改为依赖被采用的那个。之后照常验收、合并。
- 采用之前，同组的子任务不能验收通过、不能合并。候选还在排队或运行时要先停掉才能采用别的。

**限制**：

- 费用按 Agent 个数成倍增加，没有单独的预算上限（每轮运行各自受护栏约束）。
- 没有两个候选之间的并排 Diff，也没有让 AI 评判哪个更好。
- 原任务只等接口文档的后续子任务，可能在采用之前就按原任务写出的接口文档开始了；之后采用别的候选时，它不会自动重做。
- 只用演示 Agent 做过端到端测试，没有用两个真实 Agent 跑过对比。

## 9. 流程环节的运行

流程模板里的 AI 环节和命令环节也走同一套执行设施（见 [工作流 §7](../02-workflow/workflow.md#7-自定义工作流流程模板)）：

- **AI 环节**：以 `purpose=stage`、只读权限起一次工单级 Run，提示词是环节配置的提示词加工单上下文；结束后按输出最后一行的 `VERDICT: PASS` / `VERDICT: BLOCK` 判定，Run 的 id 和输出记在 `ticket_stage` 上。
- **命令环节**：在绑定项目的目录（或工单指定的子目录）里执行，受 `timeout_secs` 限制；退出码 0 通过，否则驳回并保存输出末尾。
- 并行挂点会同时启动该挂点上的所有 AI / 命令环节；应用重启时还在运行的环节标为驳回，可在工单页重跑。

## 10. 日志保留与清理

代码在 `engine/maintenance.rs`，入口是 `Engine::cleanup(CleanupOptions)`：

| 选项 | 含义 |
| --- | --- |
| `logs` | 删除超过保留天数的原始运行日志（`logs/` 下的文件）；运行中的 Run 的日志永远不删 |
| `worktrees` | 删除已完成 / 已取消子任务残留的 worktree，以及数据库里找不到主人、超过 1 天的孤儿 worktree；有未提交改动的跳过并说明原因 |
| `retention_days` | 不填时用设置里的 `log_retention_days`（默认 30 天，0 表示永久保留） |
| `dry_run` | 只统计不删除，用于界面上的预览 |

返回 `CleanupReport`：删除的日志数和释放的字节数、删除的 worktree 列表、跳过的 worktree 及原因。

- 应用启动时在后台按保留天数清理一次日志。
- 界面：设置 › 备份与导出 里的保留天数下拉和「清理」按钮（先 dry-run 预览，确认后执行）。
- 命令：Tauri `maintenance_cleanup`；本地 API `POST /api/v1/maintenance/cleanup`（仅 owner），见 [本地 API](../04-architecture/local-api.md)。
- 只删日志文件和 worktree，不删运行记录、用量统计和分支。
