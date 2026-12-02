# 数据模型（SQLite）

> 字段为设计草案，ID 使用 ULID（可排序），时间为 ISO 8601 UTC 字符串。

```sql
-- 项目
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- backend | frontend | fullstack | other
  local_path TEXT NOT NULL,
  git_url TEXT,
  default_branch TEXT DEFAULT 'main',
  context_md TEXT,                 -- 项目上下文卡片
  commands_json TEXT,              -- {setup, lint, test, build, typecheck, dev}
  default_agent TEXT,
  default_provider_id TEXT,
  created_at TEXT, updated_at TEXT
);

-- 工单
CREATE TABLE ticket (
  id TEXT PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,        -- TW-42
  title TEXT NOT NULL,
  type TEXT NOT NULL,              -- feature_backend | feature_frontend | feature_mixed | bug | chore
  status TEXT NOT NULL,            -- draft | ai_review | human_review | finalized | developing | acceptance | done | cancelled
  priority TEXT DEFAULT 'medium',
  labels_json TEXT,
  due_date TEXT,
  source_kind TEXT,                -- manual | file | feishu | github
  source_url TEXT, source_rev TEXT,
  current_version_id TEXT,
  finalized_version_id TEXT,
  acceptance_criteria_json TEXT,
  bug_info_json TEXT,
  default_agent TEXT, default_provider_id TEXT,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE ticket_project (
  ticket_id TEXT, project_id TEXT,
  role TEXT,                       -- backend | frontend
  subdir TEXT,                     -- monorepo 子目录
  PRIMARY KEY (ticket_id, project_id, role)
);

-- PRD 版本（不可变）
CREATE TABLE prd_version (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_md TEXT NOT NULL,
  author TEXT NOT NULL,            -- human | ai
  origin TEXT,                     -- import | edit | ai_suggestion | normalize | change_request
  note TEXT,
  created_at TEXT,
  UNIQUE (ticket_id, version)
);

-- 预审
CREATE TABLE review (
  id TEXT PRIMARY KEY,
  ticket_id TEXT, prd_version_id TEXT, run_id TEXT,
  summary TEXT, raw_json TEXT, created_at TEXT
);
CREATE TABLE review_issue (
  id TEXT PRIMARY KEY,
  review_id TEXT, ticket_id TEXT,
  severity TEXT,                   -- blocker | major | minor | suggestion
  category TEXT, location TEXT, problem TEXT, question TEXT, suggestion TEXT,
  resolution TEXT,                 -- open | accepted | manual | ignored | pending_confirm
  resolution_note TEXT,
  resolved_in_version_id TEXT,
  updated_at TEXT
);

-- 子任务
CREATE TABLE task (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- backend | frontend | bug | doc
  project_id TEXT NOT NULL,
  title TEXT, spec_md TEXT, acceptance_criteria_json TEXT,
  status TEXT NOT NULL,
  agent TEXT, provider_id TEXT, model TEXT,
  permission_profile TEXT,
  branch TEXT, worktree_path TEXT, base_commit TEXT,
  created_at TEXT, updated_at TEXT
);
CREATE TABLE task_dependency (
  task_id TEXT, depends_on_task_id TEXT,
  artifact_kind TEXT,              -- api_doc | done
  PRIMARY KEY (task_id, depends_on_task_id)
);
CREATE TABLE artifact (
  id TEXT PRIMARY KEY,
  task_id TEXT, kind TEXT,         -- api_doc | test_report | diff_summary
  path TEXT, commit_sha TEXT, created_at TEXT
);

-- 运行
CREATE TABLE run (
  id TEXT PRIMARY KEY,
  task_id TEXT,                    -- 预审等工单级运行时为空
  ticket_id TEXT,
  purpose TEXT,                    -- review | normalize | split | dev | rework | test_fix | impact | code_review
  parent_run_id TEXT,
  agent TEXT, provider_id TEXT, model TEXT,
  agent_session_id TEXT,
  prompt TEXT,
  command_json TEXT,               -- 实际命令（脱敏）
  status TEXT,                     -- queued | running | succeeded | failed | stopped | orphaned
  exit_code INTEGER,
  started_at TEXT, finished_at TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_tokens INTEGER,
  cost_usd REAL, cost_source TEXT, -- reported | estimated
  start_commit TEXT, end_commit TEXT,
  summary TEXT,
  raw_log_path TEXT
);
CREATE TABLE run_event (
  run_id TEXT, seq INTEGER,
  ts TEXT, type TEXT, payload_json TEXT,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE test_report (
  id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT,
  command TEXT, exit_code INTEGER, output_path TEXT, duration_ms INTEGER, created_at TEXT
);

-- 验收与评论
CREATE TABLE comment (
  id TEXT PRIMARY KEY,
  ticket_id TEXT, task_id TEXT, run_id TEXT,
  kind TEXT,                       -- note | rejection | clarification | inline
  file_path TEXT, line INTEGER,    -- 行内评论
  body_md TEXT, created_at TEXT
);

-- 时间线
CREATE TABLE timeline_event (
  id TEXT PRIMARY KEY, ticket_id TEXT, ts TEXT, type TEXT, payload_json TEXT
);

-- Provider（密钥不在库中）
CREATE TABLE provider (
  id TEXT PRIMARY KEY,
  name TEXT, protocol TEXT, base_url TEXT,
  secret_ref TEXT,                 -- 凭据管理器中的条目名
  models_json TEXT, default_model TEXT, small_model TEXT,
  extra_env_json TEXT, extra_headers_json TEXT,
  pricing_json TEXT, proxy TEXT,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE attachment (
  id TEXT PRIMARY KEY, ticket_id TEXT, file_name TEXT, path TEXT, mime TEXT, description TEXT, created_at TEXT
);
-- Agent 管理（见 03-agent/agent-management.md）
-- 早期设计的 agent_instance / project_agent_instance / runtime_request 三张表一直没有用上，
-- 已在 0011_schema_hygiene.sql 删除；Agent 按种类（agent_kind）配置，能力见设置里的能力矩阵。
CREATE TABLE run_attempt (
  id TEXT PRIMARY KEY, run_id TEXT, ordinal INTEGER,
  reason TEXT,                    -- initial / steering_restart / retry / recovery
  agent_session_id TEXT, agent_turn_ref TEXT,   -- Agent 原生 ID 只作引用
  transport TEXT,                 -- headless_cli / interactive
  status TEXT, started_at TEXT, finished_at TEXT, raw_log_path TEXT
);
CREATE TABLE context_handoff (
  id TEXT PRIMARY KEY, task_id TEXT, target_run_id TEXT,
  from_run_ids_json TEXT,
  strategy TEXT,                  -- delta / full_summary / manual
  summary_md TEXT, created_by TEXT,
  status TEXT,                    -- ready / superseded
  created_at TEXT
);
CREATE TABLE command_receipt (command_id TEXT PRIMARY KEY, result_json TEXT, created_at TEXT);
CREATE TABLE pending_effect (
  id TEXT PRIMARY KEY, kind TEXT, payload_json TEXT,
  status TEXT,                    -- pending / running / done / failed / orphaned
  attempts INTEGER, created_at TEXT, updated_at TEXT
);

-- 图片附件的来源、效力与按版本的引用索引（prd_image）见 02-workflow/prd-images.md

CREATE TABLE setting (key TEXT PRIMARY KEY, value_json TEXT);

-- 全文检索
CREATE VIRTUAL TABLE ticket_fts USING fts5(title, content, ticket_id UNINDEXED);
```

## 说明

- `run_event` 可能很大：事件在内存里缓冲，满 32 条或 100 ms 批量写入一次；原始日志文件按 设置 › 备份与导出 里的保留天数（`log_retention_days`，默认 30，0 为永久）清理，运行记录和用量统计不受影响。
- 数据库迁移使用版本化 SQL 脚本。
- 实际落地的结构以 `crates/tidewatch-core/migrations/` 为准。M1 的 `0002_m1.sql` 在上面的基础上加了：`ticket.cancelled_from`（取消前的状态，用于恢复）、`task.merged_commit`、`run.number`（子任务内第几次运行）、`run.queued_at`、`run.permission`、`run.resume_session_id`、`run.error`、`run.diff_stat_json`（合并后 worktree 已清理，Diff 统计从这里读）。
- 预留 `owner` / `assignee` 字段的扩展位，未来多人时添加。
- M4 的 `0006_m4.sql` 加了：`member`（成员与令牌哈希）、`ticket.assignee_id`、`timeline_event.actor`、`delegation`（Agent 委派出去的运行）、`question`（Agent 提给人的问题）、`sync_source` / `ticket_source`（外部同步来源，以及工单对应的外部条目和待处理的「源已变更」）、`workflow` / `ticket_stage`（自定义工作流与已通过的环节）、`task.compare_of`（多 Agent 对比的候选指向原子任务）。
- `0007_run_options.sql`：`run.reasoning_effort`、`run.ticket_project_dir`（这次运行用的工单级项目子目录）。
- `0008_task_guard.sql`：子任务级的预算 / Token / 卡住分钟数覆盖（`task.budget_usd_override` 等），`run.ignore_deps`（无视依赖强行开跑）。
- `0009_task_effort.sql`：`task.reasoning_effort`（子任务默认推理强度）。
- `0010_workflow_profiles.sql`：`ticket.workflow_id` 与 `ticket.workflow_snapshot_json`（工单创建时拍下的模板快照）；`ticket_stage.status`（`pending` / `running` / `passed` / `rejected`）、`run_id`、`output`。详见 [工作流 §7](../02-workflow/workflow.md#7-自定义工作流流程模板)。
- `0011_schema_hygiene.sql`：数据库整理，旧库升级时自动执行——
  - 删掉从未使用的 `agent_instance`、`project_agent_instance`、`runtime_request`；
  - 清掉历史遗留的孤儿行（`run_event`、`test_report`、`run_attempt`、`task_dependency`、`artifact`、`ticket_project`、`ticket_stage`、`ticket_source` 里指向已删除父记录的行），把指向不存在成员的 `ticket.assignee_id` 置空；
  - 加 `AFTER DELETE` 触发器做级联：删 Run 连带删事件、测试报告、尝试记录；删子任务连带删依赖关系和产物；删工单连带删项目绑定、环节记录、外部来源；删项目 / 同步来源时删掉对应的工单绑定；删成员时把分配给他的工单改成未分配。以后再删父记录不会留下孤儿。
