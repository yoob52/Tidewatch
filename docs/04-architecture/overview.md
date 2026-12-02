# 系统架构

## 1. 技术选型（当前实现）

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 桌面壳 | **Tauri 2** | 安装包小、内存占用低、Rust 后端便于进程管理与 Windows API；见 [ADR-0001](../adr/0001-desktop-shell-tauri.md) |
| 前端 | React 19 + TypeScript + Vite | 不依赖 UI 组件库，样式在 `src/styles.css`（明 / 暗两套主题变量）；长日志用 `@tanstack/react-virtual` 虚拟滚动 |
| Markdown 与 Diff | 自研渲染器（`src/lib/markdown.tsx`、`mdInline.ts`、`highlight.ts`）+ `diff` 包做行级对比（`src/lib/lineDiff.ts`） | 没有引入重型编辑器 |
| 后端核心 | Rust workspace：`crates/tidewatch-core`（核心库）、`crates/twctl`（命令行 / 演示 Agent）、`src-tauri`（桌面壳） | 进程、git、文件、数据库都在核心库里，桌面壳只做命令转发 |
| 数据库 | SQLite（`rusqlite`，bundled），WAL；1 个写连接 + 最多 4 个只读连接 | 本地优先、零运维；见 [ADR-0005](../adr/0005-local-first-sqlite.md) |
| git 操作 | 调用系统 `git` CLI | worktree 支持最完整，行为与用户日常一致 |
| 文档解析 | `pdf-extract`、`zip` + `roxmltree`（docx） | 见 [工单来源](../02-workflow/ticket-sources.md) |
| 本地 API | `tiny_http` 提供 REST + MCP（streamable HTTP） | 见 [本地 API](local-api.md) |
| 密钥 | Windows 凭据管理器（`windows-sys` 调 Credential API） | 不明文落盘 |
| 测试 | `cargo test`（核心 + `twctl` 集成测试）、Vitest（前端纯函数）、Clippy | 见下文「持续集成」 |

## 2. 模块划分

```
┌──────────────────────────── Tauri WebView（React，src/） ────────────────────────────┐
│ 总览 │ 看板 │ 工单详情（审核/子任务/验收） │ 预审 / DAG / 验收舞台 │ 运行 │ 项目 │ 统计 │ 设置 │
└───────────────▲──────────────────────────────────────────────────▲──────────────────┘
                │ invoke（src/lib/api.ts）                            │ engine-event（状态 / 日志）
┌───────────────┴──────── src-tauri（lib.rs + commands/*.rs） ───────┴──────────────────┐
│  system  settings  workflows  sync  projects  tickets  review  tasks  runs  skills  maintenance │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
┌───────────────────────────────────────┴──── crates/tidewatch-core ────────────────────┐
│ engine/（scheduler · executor · lifecycle · pr · plan · events · maintenance · *_flow）│
│ store/（tickets · tasks · runs · workflows · projects · providers · members · …）     │
│ agent/（claude · codex · opencode · gemini · aider · mock）  api/（REST · MCP）       │
│ git  guard  prompt  provider  process  sync/（github · feishu）  import  secrets  update │
│                              db（SQLite，migrations/）                                  │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ spawn
                 claude / codex / opencode / gemini / aider CLI · git · 项目测试命令
```

### 2.1 核心库 `crates/tidewatch-core/src`

| 模块 | 职责 |
| --- | --- |
| `engine/mod.rs` | `Engine` 入口：启动、配置、共享状态、对外方法；启动时恢复中断的 Run 并在后台做日志保留清理 |
| `engine/scheduler.rs` | 队列、并发上限、依赖解锁、暂停 / 恢复调度 |
| `engine/executor.rs` | 拉起 Agent 进程、读事件、预算与卡住护栏、自动提交与测试 |
| `engine/lifecycle.rs` | 子任务验收、驳回、合并、取消 |
| `engine/pr.rs` | 推分支、建 PR、同步 PR 状态 |
| `engine/plan.rs` | 计算一次 Run 的计划（Agent、Provider、模型、权限、提示词） |
| `engine/events.rs` | 运行事件缓冲批量落库（满 32 条或 100 ms 写一次）、广播 `EngineEvent` |
| `engine/maintenance.rs` | 日志保留与 worktree 清理（`Engine::cleanup`） |
| `engine/ticket_flow.rs` | 工单流程：预审、定稿、拆分、开发、流程模板环节（通过 / 驳回 / 运行） |
| `engine/api_flow.rs`、`compare_flow.rs`、`followup_flow.rs`、`smart_flow.rs` | API 文档依赖、多 Agent 对比、追问 / 续跑、智能拆分与影响分析 |
| `store/` | 各表的读写与校验；`workflows.rs` 是流程模板、挂点、匹配与快照 |
| `agent/` | 各 Agent 的命令构造、事件解析与能力；`mock*.rs` 是不花钱的演示 Agent |
| `api/` | 本地 REST（`rest.rs`）、MCP（`mcp.rs`）与只读看板页 |
| `guard.rs` | 按 shell 语法切分命令后做危险命令拦截 |
| `db.rs` | 连接池（写 / 读分离）与迁移（`migrations/0001`–`0011`） |
| 其他 | `git`、`prompt`、`provider`、`process`（Job Object / 进程组）、`sync`（GitHub / 飞书）、`import`、`secrets`、`skills`、`backup`、`update` |

### 2.2 桌面壳 `src-tauri/src`

- `lib.rs`：应用启动（数据目录、数据库、`Engine`、托盘、事件转发）和 `generate_handler!` 命令清单。
- `commands/`：按领域拆分的 Tauri 命令，均为 `#[tauri::command(async)]`，阻塞的核心调用放进 `spawn_blocking`（`commands/mod.rs` 的 `blocking` 帮助函数），不卡 WebView。文件：`system`、`settings`、`workflows`、`sync`、`projects`、`tickets`、`review`、`tasks`、`runs`、`skills`、`maintenance`。
- `notify.rs`（系统通知）、`tray.rs`（托盘）、`updater.rs`（应用内更新）。

### 2.3 前端 `src/`

- `App.tsx` + `lib/route.ts`：基于 hash 的路由，见 [界面设计](../05-ui/ui-design.md#4-路由)。
- `lib/data.tsx`：数据分三个上下文（实时 Live / 配置 Config / 统计 Stats），各页只订阅自己需要的部分。
- `pages/`：总览、看板、工单、预审 / DAG / 验收舞台（`StageViews.tsx` + `StageBody.tsx`）、运行、项目、统计、设置；工单子任务页拆在 `pages/ticket-tasks/`，设置页拆在 `pages/settings/`。
- `components/`：`WorkflowEditor`（流程模板时间线）、`TaskDagView`（子任务 DAG）等；`lib/ErrorBoundary.tsx` 兜住单页渲染错误，切页面自动复位。
- `lib/`：`api.ts`（类型化的 Tauri 调用）、`markdown.tsx` / `lineDiff.ts` / `highlight.ts`、`workflowMatch.ts`（前端预测会命中的模板）、`format.ts`；纯函数测试在 `lib/__tests__/`（Vitest）。

## 3. 领域事件

模块间通过事件解耦（进程内事件总线），同时写入工单时间线。【建议】有外部副作用的操作（启动 / 停止 Run、回复审批、打检查点）改为"命令 + 事件 + 待执行副作用同一事务落盘，再由 worker 执行"，命令可幂等重试，重启后据此恢复，见 [Agent 管理 §10](../03-agent/agent-management.md)：

`TicketCreated`、`PrdVersionCreated`、`ReviewCompleted`、`TicketFinalized`、`TaskUnblocked`、`RunStarted`、`RunEvent`、`RunFinished`、`TestsFinished`、`TaskRejected`、`TaskAccepted`、`TicketMerged`、`ChangeRequested`。

## 4. 关键时序：混合需求从定稿到验收

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as WorkflowEngine
    participant S as Scheduler
    participant R as RunManager
    participant G as GitService
    U->>W: 定稿
    W->>W: 锁定版本 + 拆分(BE, FE←api_doc)
    W->>G: 创建两个 worktree
    W->>S: 入队 BE；FE=blocked
    S->>R: 启动 BE Run（Claude Code）
    R-->>G: 检测到 docs/api/TW-42.md 提交
    G-->>S: 产物 api_doc 就绪
    S->>R: 启动 FE Run（Codex），附 API 文档
    R-->>W: 两个 Run 结束 → 自动测试
    W-->>U: 通知：进入验收
    U->>W: 打回 FE（附意见）
    W->>S: FE 返工 Run（resume）
    U->>W: 全部通过
    W->>G: 合并 + 清理
```

## 5. 应用生命周期

- 启动：环境检测（git / Agent CLI 版本）、恢复未完成 Run 的状态（标记 `orphaned`）、把还在运行的流程环节标为驳回、清理残留进程，后台按保留天数清理旧日志。
- 托盘常驻：关闭窗口不退出，运行中的任务继续；托盘图标显示运行数。
- 退出：有运行中任务时确认。
- 更新：Tauri updater（P1）。检查更新只读 GitHub 上最新发布的版本号；有新版本时用户点「下载并安装」并确认后，才从发布页的 `latest.json` 找到安装包下载，用打包时内置的公钥校验签名，通过后安装并重启（Windows 上交给 NSIS 安装程序）。校验不过不安装；有运行在进行时不安装；没有内置公钥的构建只给出发布页地址。

### 发布新版本

发版由 `.github/workflows/release.yml` 完成，推送标签即触发：

1. 把 `Cargo.toml`（workspace 版本，各 crate 继承）、`package.json`、`src-tauri/tauri.conf.json` 改成同一个新版本，并同步 `Cargo.lock`、`package-lock.json`，提 PR，CI 通过后合并进 main。
2. 在 main 上打标签并推送：`git tag v<版本号> && git push origin v<版本号>`。标签和版本号不一致时工作流直接报错，不发布。
3. 工作流在 Windows 上构建 NSIS 安装包，建一个同名的 GitHub Release（发布说明自动生成），把安装包传上去。几分钟后在仓库的 Releases 页能看到。

想先试一次构建而不发布：在 Actions 页选 Release 工作流点 Run workflow，安装包留在那次运行的 Artifacts 里。

发错了：在 Releases 页删掉这个 Release 和标签，修好后重新打同一个标签。

**签名与应用内更新**（一次性准备，不做也能发版，只是用户要从发布页手动下载安装）：

1. `npx tauri signer generate -w tidewatch.key` 生成签名密钥。
2. 私钥（`tidewatch.key` 的内容）存成仓库 Secret `TAURI_SIGNING_PRIVATE_KEY`；设了密码再加 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。私钥丢了，已经装出去的版本就再也收不到应用内更新。
3. 公钥（`tidewatch.key.pub` 的内容）写进 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，合并进 main。

配了 Secret 之后，工作流会给安装包签名，并多发布 `.sig` 和应用内更新读的 `latest.json`。应用内安装要两头都齐：用户手里的版本内置了公钥，新版本带签名。

当前仓库已经配好签名 Secret 和公钥，每次发版都会带 `.sig` 和 `latest.json`。

## 6. 持续集成

`.github/workflows/ci.yml` 在每个 PR 和 main 上跑四个任务，全部通过才合并：

| 任务 | 内容 |
| --- | --- |
| `core` | Ubuntu 与 Windows 上 `cargo test -p tidewatch-core -p twctl`，再跑一遍 `twctl demo` |
| `clippy` | `cargo clippy --workspace --all-targets -- -D warnings` |
| `frontend` | Node 22：`npm ci`、`npm run build`（含 `tsc`）、`npm test`（Vitest） |
| `windows-app` | Windows 上构建 Tauri NSIS 安装包，确认能打包 |
