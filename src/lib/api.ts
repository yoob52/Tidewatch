import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export interface SystemInfo {
  version: string;
  data_dir: string;
  db_path: string;
  schema_version: number;
  sqlite_version: string;
  git_version: string | null;
  long_paths_hint: string | null;
  os: string;
  secret_store: string;
}

export type AgentKind = 'claude_code' | 'codex' | 'opencode' | 'gemini' | 'aider' | 'mock';

export interface Detection {
  kind: AgentKind;
  installed: boolean;
  path: string | null;
  version: string | null;
}

export interface Settings {
  workspace_dir: string | null;
  max_concurrency: number;
  default_agent: string;
  default_provider_id: string | null;
  default_permission: string;
  /** Windows 上 Agent 跑命令用的 Shell。 */
  agent_shell: 'auto' | 'pwsh' | 'powershell' | 'git_bash';
  auto_test: boolean;
  /** 自动检查没过时最多让 Agent 自己修几次；0 不自动修。 */
  auto_fix_attempts: number;
  /** 子任务进入待验收时自动发起 AI 交叉审查。 */
  auto_cross_review: boolean;
  merge_mode: 'merge' | 'squash';
  delete_branch_after_merge: boolean;
  notifications: boolean;
  /** 关闭按钮缩到系统托盘；关掉则直接退出。 */
  close_to_tray: boolean;
  run_timeout_minutes: number;
  /** 确认拆分 / 影响分析后立刻开始开发。 */
  auto_develop: boolean;
  /** 依赖满足（比如接口文档出来）后，等它的子任务自动入队。 */
  auto_start_unblocked: boolean;
  /** 单次 Run 的花费上限（美元）；0 不限。 */
  budget_usd_per_run: number;
  /** 单次 Run 的 Token 上限（输入 + 输出）；0 不限。 */
  budget_tokens_per_run: number;
  /** Agent 连续多少分钟没输出算卡住；0 不检测。 */
  stuck_minutes: number;
  stuck_action: 'notify' | 'stop';
  stop_on_danger: boolean;
  /** 开发阶段也把已被取代的参考图发给 Agent。 */
  send_superseded_images: boolean;
  /** 本地 HTTP / MCP 接口。 */
  api_enabled: boolean;
  api_port: number;
  /** 监听所有网卡，局域网里的其他人可以带令牌访问。 */
  api_remote: boolean;
  /** 原始运行日志保留几天；0 不按天数删。 */
  log_retention_days: number;
}

export interface Member {
  id: string;
  name: string;
  role: 'owner' | 'member' | 'viewer';
  token_hint: string | null;
  disabled: boolean;
  created_at: string;
  last_seen_at: string | null;
}

/** 环节挂在主干的哪个位置。 */
export type Gate = 'before_review' | 'before_finalize' | 'before_develop' | 'before_merge' | 'before_done';
export type StageKind = 'human' | 'agent' | 'command';
/** 打回时能退到的状态。 */
export type ReworkTarget = 'draft' | 'human_review' | 'developing';

/** 自定义环节：人工闸口 / AI 环节 / 命令门禁，挂在 5 个挂点上。 */
export interface Stage {
  id: string;
  name: string;
  gate: Gate;
  kind: StageKind;
  hint: string;
  checklist: string[];
  /** 空为任何人，owner 只有所有者，member 所有者和成员。 */
  approver_role: '' | 'owner' | 'member';
  /** 空按挂点决定。 */
  reject_to: '' | ReworkTarget;
  prompt: string;
  agent: string | null;
  model: string | null;
  provider_id: string | null;
  /** AI 环节没有阻塞问题时自动通过。 */
  auto_pass: boolean;
  command: string;
  timeout_secs: number;
}

/** 流程级策略；null 继承全局设置。 */
export interface Strategy {
  skip_review: boolean | null;
  auto_develop: boolean | null;
  auto_cross_review: boolean | null;
  auto_done: boolean | null;
  default_permission: string | null;
  default_agent: string | null;
}

export interface WorkflowConfig {
  /** 匹配规则：为空不限，填了的都要满足。 */
  ticket_types: TicketType[];
  project_ids: string[];
  /** 带其中任一标签就算匹配。 */
  labels: string[];
  priorities: Priority[];
  /** 多个模板都匹配时选大的。 */
  priority: number;
  gate_modes: Partial<Record<Gate, 'serial' | 'parallel'>>;
  stages: Stage[];
  auto_done: boolean;
  strategy: Strategy;
}

export interface Workflow {
  id: string;
  name: string;
  config: WorkflowConfig;
  enabled: boolean;
  created_at: string;
}

export interface WorkflowInput {
  name: string;
  config: WorkflowConfig;
  enabled: boolean;
}

/** 工单建单时固化的模板。 */
export interface WorkflowSnapshot {
  id: string;
  name: string;
  config: WorkflowConfig;
  taken_at: string;
}

/** 工单实际生效的策略。 */
export interface Effective {
  skip_review: boolean;
  auto_develop: boolean;
  auto_cross_review: boolean;
  auto_done: boolean;
  default_permission: string;
  default_agent: string;
}

export interface StageState {
  id: string;
  name: string;
  gate: Gate;
  kind: StageKind;
  hint: string;
  checklist: string[];
  approver_role: Stage['approver_role'];
  status: 'pending' | 'running' | 'passed' | 'rejected';
  passed_at: string | null;
  decided_at: string | null;
  actor: string | null;
  note: string | null;
  /** AI / 命令环节的输出摘要。 */
  output: string | null;
  run_id: string | null;
  /** 现在轮到它。 */
  current: boolean;
}

export interface SourceConfig {
  /** GitHub：owner/name。 */
  repo: string;
  labels: string[];
  write_back: boolean;
  /** 飞书：自建应用的 App ID。 */
  app_id: string;
  api_base: string | null;
  project_id: string | null;
  ticket_type: TicketType;
}

export interface SyncSource {
  id: string;
  kind: 'github' | 'feishu';
  name: string;
  config: SourceConfig;
  enabled: boolean;
  has_secret: boolean;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface SourceInput {
  kind: 'github' | 'feishu';
  name: string;
  config: SourceConfig;
  enabled: boolean;
}

/** 工单的外部来源；pending_* 是外部还没导入的那一版。 */
export interface TicketSource {
  ticket_id: string;
  source_id: string;
  kind: 'github' | 'feishu';
  source_name: string;
  external_id: string;
  url: string;
  rev: string;
  pending_rev: string | null;
  pending_title: string | null;
  pending_md: string | null;
  pending_at: string | null;
  remote_state: string | null;
  written_back_at: string | null;
}

export interface SyncReport {
  created: string[];
  changed: string[];
  comments: number;
  written_back: string[];
  warnings: string[];
}

export interface ApiStatus {
  running: boolean;
  port: number | null;
  remote: boolean;
  error: string | null;
  lan_urls: string[];
}

/** Agent 经 MCP 提给人的问题。 */
export interface Question {
  id: string;
  ticket_id: string;
  task_id: string | null;
  run_id: string | null;
  body: string;
  options: string[];
  status: 'open' | 'answered' | 'dismissed';
  answer: string | null;
  answered_by: string | null;
  consumed_run_id: string | null;
  created_at: string;
  answered_at: string | null;
}

export interface Commands {
  setup: string | null;
  lint: string | null;
  typecheck: string | null;
  test: string | null;
  build: string | null;
  dev: string | null;
}

export interface ProjectInput {
  name: string;
  kind: string;
  local_path: string;
  git_url: string | null;
  default_branch: string | null;
  context_md: string;
  commands: Commands;
  default_agent: string | null;
  default_provider_id: string | null;
}

export interface Project extends Omit<ProjectInput, 'default_branch'> {
  id: string;
  default_branch: string;
  created_at: string;
  updated_at: string;
  /** 这个仓库下现在还留着 worktree 的子任务数（左侧项目列表的 `2 wt` 角标）。只读，保存项目时不用传。 */
  active_worktrees: number;
}

export interface Pricing {
  input_per_mtok: number;
  output_per_mtok: number;
  cache_per_mtok: number;
}

export interface ProviderInput {
  name: string;
  protocol: 'native' | 'anthropic' | 'openai_responses' | 'openai_chat' | 'gemini';
  base_url: string | null;
  models: string[];
  default_model: string | null;
  small_model: string | null;
  extra_env: [string, string][];
  pricing: Pricing | null;
  proxy: string | null;
  /** 模型只能处理文字：图片改发文字描述。 */
  text_only: boolean;
}

export interface Attachment {
  id: string;
  ticket_id: string | null;
  file_name: string;
  mime: string;
  description: string | null;
  /** prd：随原始 PRD 导入；user：需求方之后贴的。 */
  origin: 'prd' | 'user';
  sha256: string;
  width: number | null;
  height: number | null;
  created_at: string;
}

export interface Imported {
  file_name: string;
  markdown: string;
  attachments: Attachment[];
  warnings: string[];
}

export interface Provider extends ProviderInput {
  id: string;
  /** 凭据管理器里的条目名；有值表示已保存密钥。密钥本身不会回到界面。 */
  secret_ref: string | null;
  created_at: string;
  updated_at: string;
}

export type TicketType = 'feature_backend' | 'feature_frontend' | 'feature_mixed' | 'bug' | 'chore';
export type TicketStatus =
  | 'draft'
  | 'ai_review'
  | 'human_review'
  | 'finalized'
  | 'developing'
  | 'acceptance'
  | 'done'
  | 'cancelled';
export type Priority = 'urgent' | 'high' | 'medium' | 'low';

export interface TicketProject {
  project_id: string;
  role: string;
  subdir: string | null;
}

export interface TicketInput {
  title: string;
  type: TicketType;
  priority: Priority;
  labels: string[];
  due_date: string | null;
  content_md: string;
  projects: TicketProject[];
  acceptance_criteria: string[];
  bug_info?: unknown;
  source_kind?: 'manual' | 'file';
  default_agent: string | null;
  default_provider_id: string | null;
  /** 手动指定的工作流模板；null 按规则自动匹配。 */
  workflow_id?: string | null;
}

export interface Ticket {
  id: string;
  key: string;
  title: string;
  type: TicketType;
  status: TicketStatus;
  priority: Priority;
  labels: string[];
  due_date: string | null;
  source_kind: string;
  current_version_id: string | null;
  finalized_version_id: string | null;
  acceptance_criteria: string[];
  bug_info: unknown;
  default_agent: string | null;
  default_provider_id: string | null;
  cancelled_from: TicketStatus | null;
  /** 变更进行中：发起变更时的定稿版本。 */
  change_from_version_id: string | null;
  change_reason: string | null;
  assignee_id: string | null;
  created_at: string;
  updated_at: string;
  projects: TicketProject[];
  /** 建单时固化的工作流模板。 */
  workflow_id: string | null;
}

export interface TicketSummary extends Ticket {
  tasks_total: number;
  tasks_done: number;
  tasks_running: number;
  issues_open: number;
  /** 正在等的自定义环节（自定义工作流）。 */
  waiting_stage: string | null;
}

export interface PrdVersion {
  id: string;
  ticket_id: string;
  version: number;
  content_md: string;
  author: string;
  origin: string | null;
  note: string | null;
  created_at: string;
}

export interface TimelineEvent {
  id: string;
  ts: string;
  type: string;
  payload: Record<string, unknown>;
  /** 经接口操作的成员名；本机操作为空。 */
  actor: string | null;
}

export type TaskStatus =
  | 'pending'
  | 'blocked'
  | 'queued'
  | 'running'
  | 'review'
  | 'changes_requested'
  | 'accepted'
  | 'merged'
  | 'failed'
  | 'stopped'
  | 'cancelled';

export interface TaskInput {
  ticket_id: string;
  kind: 'backend' | 'frontend' | 'bug' | 'doc';
  project_id: string;
  title: string;
  spec_md: string;
  acceptance_criteria: string[];
  agent: string | null;
  provider_id: string | null;
  model: string | null;
  permission_profile: string | null;
  depends_on: string[];
  /** depends_on 里只等接口文档的那些。 */
  api_doc_deps?: string[];
  /**
   * 子任务级护栏覆盖（下面三项同理）：null / 不传 跟随全局设置，0 这个子任务不限，正数为它自己的上限。
   * 单轮运行的花费上限（美元），覆盖 `Settings.budget_usd_per_run`。
   */
  budget_usd_override?: number | null;
  /** 单轮运行的 Token 上限（输入 + 输出），覆盖 `Settings.budget_tokens_per_run`。 */
  budget_tokens_override?: number | null;
  /** 连续多少分钟没输出算卡住，覆盖 `Settings.stuck_minutes`。 */
  stuck_minutes_override?: number | null;
  /** 这个子任务默认的思考程度：null 跟随 Agent 默认；单次运行时选的优先于它。 */
  reasoning_effort?: string | null;
}

/** 子任务实际生效的护栏（并发舞台卡片上的「预算上限 $3.00」、Guard 空闲阈值）。 */
export interface EffectiveGuard {
  /** 0 不限。 */
  budget_usd: number;
  /** 0 不限。 */
  budget_tokens: number;
  /** 0 不检测。 */
  stuck_minutes: number;
  stuck_action: Settings['stuck_action'];
  /** 哪些项来自子任务自己的覆盖。 */
  overridden: { budget_usd: boolean; budget_tokens: boolean; stuck_minutes: boolean };
}

/** 和引擎同样的规则算出子任务实际生效的护栏：有覆盖用覆盖，否则用全局设置。 */
export function effectiveGuard(task: TaskInput, settings: Settings): EffectiveGuard {
  const pick = (v: number | null | undefined, global: number) => (v ?? null) === null ? global : (v as number);
  return {
    budget_usd: pick(task.budget_usd_override, settings.budget_usd_per_run),
    budget_tokens: pick(task.budget_tokens_override, settings.budget_tokens_per_run),
    stuck_minutes: pick(task.stuck_minutes_override, settings.stuck_minutes),
    stuck_action: settings.stuck_action,
    overridden: {
      budget_usd: task.budget_usd_override != null,
      budget_tokens: task.budget_tokens_override != null,
      stuck_minutes: task.stuck_minutes_override != null,
    },
  };
}

export interface Task extends TaskInput {
  id: string;
  status: TaskStatus;
  branch: string | null;
  worktree_path: string | null;
  base_commit: string | null;
  merged_commit: string | null;
  /** 用户手动推送到远程时分支的提交。 */
  pushed_commit: string | null;
  /** 用户手动开的 PR。 */
  pr_url: string | null;
  /** 多 Agent 同题对比的候选：被对比的那个子任务的 id。 */
  compare_of: string | null;
  created_at: string;
  updated_at: string;
}

/** 同题对比的一个候选：用哪个 Agent / Provider / 模型。 */
export interface CompareOption {
  agent: string;
  provider_id: string | null;
  model: string | null;
}

export interface FileStat {
  path: string;
  added: number;
  removed: number;
}

export type RunStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'finalizing'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'orphaned';

export interface Run {
  id: string;
  task_id: string | null;
  ticket_id: string | null;
  number: number;
  purpose: string;
  parent_run_id: string | null;
  agent: string;
  provider_id: string | null;
  model: string | null;
  permission: string | null;
  agent_session_id: string | null;
  resume_session_id: string | null;
  prompt: string;
  command: string | null;
  status: RunStatus;
  exit_code: number | null;
  queued_at: string | null;
  started_at: string | null;
  agent_finished_at: string | null;
  finished_at: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_usd: number | null;
  cost_source: 'reported' | 'estimated' | null;
  start_commit: string | null;
  end_commit: string | null;
  summary: string | null;
  raw_log_path: string | null;
  error: string | null;
  diff_stat: FileStat[];
}

/** 追加指令的方式：运行中引导 / 打断重开 / 排到这轮之后。 */
export type FollowupMode = 'steer' | 'restart' | 'queue';
export interface FollowupResult {
  outcome: 'steered' | 'queued' | 'restarting' | 'started';
  run_id: string | null;
}

export type SkillTarget = 'claude_code' | 'codex' | 'shared';
export interface InstalledSkill {
  name: string;
  description: string;
  target: SkillTarget;
  dir: string;
  files: number;
  origin: string | null;
}
export interface MarketSkill {
  id: string;
  source: string;
  skillId: string;
  name: string;
  installs: number;
}
export interface SkillPreview {
  name: string;
  description: string;
  source: string;
  path: string;
  content: string;
  files: string[];
  commit: string;
}

export interface RunRow extends Run {
  ticket_key: string | null;
  ticket_title: string | null;
  task_title: string | null;
}

export interface RunEvent {
  run_id: string;
  seq: number;
  ts: string;
  /** spawned / worktree / session_started / text / thinking / tool_call / tool_result / command / file_change /
   *  usage / finished / error / raw / stderr / commit / check_started / check_finished / status */
  type: string;
  payload: Record<string, unknown>;
}

export interface TestReport {
  id: string;
  run_id: string;
  task_id: string | null;
  command: string;
  exit_code: number | null;
  output_path: string | null;
  duration_ms: number;
  created_at: string;
}

export interface StartOptions {
  runtime?: RunOverrides;
  instruction?: string | null;
  fresh_session?: boolean;
  prompt_override?: string | null;
  command_id?: string | null;
  /**
   * 强制提前启动：不等依赖的子任务完成，「等依赖」（blocked）的子任务也能开始。
   * 工单时间线会记一条 `task_force_started`（带没满足的那个依赖）。full_auto 仍要先让用户确认。
   */
  ignore_deps?: boolean;
}

/** 调度流状态（并发舞台右上角的「暂停流」）。暂停只在内存里，应用重启后自动恢复派发。 */
export interface SchedulerStatus {
  paused: boolean;
  /** 暂停时间（RFC 3339）；没暂停时为 null。 */
  paused_at: string | null;
  /** 正在跑的运行数（不含 Agent 委派出去的）。 */
  running: number;
  /** 排队中的运行数。 */
  queued: number;
  max_concurrency: number;
}

export interface RunOverrides {
  model?: string;
  reasoning_effort?: string;
}

export interface TicketRunOptions {
  runtime?: RunOverrides;
  resume_run_id?: string;
  /** 这次运行换用的 Agent / Provider；不传跟随工单 → 项目 → 全局默认。 */
  agent?: string;
  provider_id?: string;
}

export interface TicketRunConfig {
  agent: string;
  provider_id: string | null;
  model: string | null;
  /** 不单独选时会用的思考程度（子任务保存的那个）。 */
  reasoning_effort?: string | null;
  reusable_run?: { id: string; number: number; purpose: string } | null;
}

export interface DevelopmentTaskPlan {
  id: string;
  title: string;
  config: TicketRunConfig;
}

export interface RunPlan {
  agent: string;
  provider_id: string | null;
  model: string | null;
  permission: string;
  resume: [string, string] | null;
  prompt: string;
  handoff: { from_run_id: string; summary_md: string } | null;
}

export type Severity = 'blocker' | 'major' | 'minor' | 'suggestion';
export type Resolution = 'open' | 'accepted' | 'manual' | 'ignored' | 'pending_confirm';

export interface Review {
  id: string;
  ticket_id: string;
  prd_version_id: string | null;
  run_id: string | null;
  summary: string;
  scope: { backend?: boolean; frontend?: boolean } | null;
  criteria_draft: string[];
  error: string | null;
  created_at: string;
}

export interface Issue {
  id: string;
  review_id: string;
  ticket_id: string;
  code: string;
  severity: Severity;
  category: string;
  location: string;
  problem: string;
  question: string | null;
  suggestion: string | null;
  resolution: Resolution;
  resolution_note: string | null;
  resolved_in_version_id: string | null;
  updated_at: string;
}

export interface TaskDraft {
  ref: string;
  kind: string;
  /** 项目名或项目 id。 */
  project: string;
  title: string;
  spec: string;
  acceptance_criteria: string[];
  depends_on: string[];
  dependency_kind: string | null;
  agent: string | null;
}

export interface TaskImpact {
  task_id: string;
  impact: 'none' | 'rework';
  instruction: string;
}

export interface Proposal {
  id: string;
  ticket_id: string;
  kind: 'split' | 'impact';
  prd_version_id: string | null;
  run_id: string | null;
  status: 'running' | 'pending' | 'applied' | 'discarded' | 'failed';
  content: { summary?: string; tasks?: unknown[]; new_tasks?: unknown[] } | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface Artifact {
  id: string;
  task_id: string;
  kind: string;
  path: string;
  commit_sha: string | null;
  created_at: string;
}

export interface InlineComment {
  file_path: string;
  line: number | null;
  body: string;
}

export interface RejectInput {
  note: string;
  comments?: InlineComment[];
  rerun?: boolean;
}

export interface TemplateInfo {
  name: string;
  title: string;
  description: string;
  default: string;
  content: string;
  customized: boolean;
  variables: string[];
}

export interface TaskDiff {
  base: string;
  files: FileStat[];
  patch: string;
  truncated: boolean;
}

export interface TicketDraft {
  title: string;
  type: TicketType;
  content_md: string;
  priority: Priority;
  labels: string[];
  project_ids: string[];
  bug_info: { steps?: string; expected?: string; actual?: string } | null;
  reasons: string[];
}

/** AI 分析的结果：在 TicketDraft 上多了是谁分析的。 */
export interface SmartAnalysis extends TicketDraft {
  agent: string;
  provider: string | null;
  model: string | null;
}

export interface UpdateInfo {
  current: string;
  /** 还没有任何发布时为 null。 */
  latest: string | null;
  newer: boolean;
  url: string | null;
  notes: string | null;
  /** 这个版本不能在应用内安装的原因；能装时为 null。 */
  install_blocked: string | null;
}

/** 应用内更新的进度。 */
export type UpdateProgress =
  | { phase: 'checking' | 'installing' | 'restarting' }
  | { phase: 'downloading'; downloaded: number; total: number | null };

export interface ProviderCompat {
  agent: string;
  agent_name: string;
  compatible: boolean;
  /** 不兼容时的 LiteLLM 配置说明（Markdown）。 */
  bridge_guide: string | null;
}

export interface CleanupOptions {
  logs?: boolean;
  worktrees?: boolean;
  retention_days?: number | null;
  dry_run?: boolean;
}

export interface CleanupReport {
  dry_run: boolean;
  retention_days: number;
  logs_removed: number;
  log_bytes_freed: number;
  worktrees_removed: string[];
  worktrees_skipped: { path: string; reason: string }[];
}

export interface BackupFile {
  name: string;
  path: string;
  bytes: number;
}

export interface Exported {
  dir: string;
  tickets: number;
  attachments: number;
  /** 数据库里有记录、但文件已经不在的附件。 */
  missing: string[];
}

export interface PrInput {
  title: string;
  body: string;
  draft: boolean;
}

export interface CodeFinding {
  severity: 'blocker' | 'major' | 'minor';
  file: string | null;
  line: number | null;
  title: string;
  detail: string;
  suggestion: string;
}

/** AI 交叉审查：新会话只读看完子任务的 Diff 后给的问题列表，只供参考。 */
export interface CodeReview {
  id: string;
  task_id: string;
  ticket_id: string;
  run_id: string;
  head_commit: string | null;
  agent: string;
  model: string | null;
  status: 'running' | 'done' | 'failed';
  summary: string | null;
  findings: CodeFinding[];
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TicketDetail {
  ticket: Ticket;
  versions: PrdVersion[];
  tasks: Task[];
  runs: Run[];
  timeline: TimelineEvent[];
  reviews: Review[];
  issues: Issue[];
  split: Proposal | null;
  impact: Proposal | null;
  artifacts: Artifact[];
  code_reviews: CodeReview[];
  questions: Question[];
  assignee: string | null;
  source: TicketSource | null;
  stages: StageState[];
  workflow: WorkflowSnapshot | null;
  strategy: Effective;
}

export interface RunDetail {
  run: RunRow;
  events: RunEvent[];
  reports: TestReport[];
}

export interface AgentStat {
  agent: string;
  runs: number;
  succeeded: number;
  failed: number;
  stopped: number;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_usd: number;
  agent_seconds: number;
}

export interface Stats {
  tickets_total: number;
  tickets_done: number;
  avg_cycle_hours: number | null;
  runs_total: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  agents: AgentStat[];
  days: { day: string; runs: number; cost_usd: number; tokens: number }[];
  providers: [string | null, number, number][];
  /** 最近 8 周每周完成的工单数，旧的在前；week 是那一周的周一。 */
  weeks: { week: string; done: number }[];
  rework_runs: number;
  auto_fix_runs: number;
  auto_fix_succeeded: number;
  code_reviews: number;
  code_review_findings: number;
}

export type EngineEvent =
  | { type: 'run_event'; event: RunEvent }
  | { type: 'changed'; ticket_id: string | null; task_id: string | null; run_id: string | null }
  | {
      type: 'run_finished';
      run_id: string;
      task_id: string;
      ticket_key: string;
      task_title: string;
      status: RunStatus;
      failed_checks: string[];
    }
  | { type: 'review_finished'; ticket_id: string; ticket_key: string; ticket_title: string; issues: number; blockers: number; error: string | null }
  | { type: 'proposal_ready'; ticket_id: string; ticket_key: string; ticket_title: string; kind: 'split' | 'impact'; error: string | null }
  | { type: 'question_asked'; question_id: string; ticket_id: string; ticket_key: string; body: string }
  /** 调度流暂停 / 恢复了（任何入口触发都会推，包括本地 REST）。 */
  | { type: 'scheduler'; paused: boolean; paused_at: string | null }
  | { type: 'api_doc_ready'; ticket_key: string; task_title: string; path: string; unblocked: number };

export const api = {
  systemInfo: () => invoke<SystemInfo>('system_info'),
  /** 托盘菜单跟着界面语言走。 */
  trayLabels: (show: string, quit: string, tooltip: string, quitMessage: string, cancel: string) =>
    invoke<void>('tray_labels', { show, quit, tooltip, quitMessage, cancel }),
  /** 这个协议的 Provider 哪个 Agent 能直接用；不能的给出 LiteLLM 桥接说明。 */
  providerCompat: (name: string, protocol: string, baseUrl: string | null, defaultModel: string | null) =>
    invoke<ProviderCompat[]>('provider_compat', { name, protocol, baseUrl, defaultModel }),
  /** 联网读 GitHub 上最新发布的版本号。 */
  updateCheck: () => invoke<UpdateInfo>('update_check'),
  /** 下载、校验签名并安装，然后重启；成功时不会返回。 */
  updateInstall: (expectedVersion: string) => invoke<void>('update_install', { expectedVersion }),
  /** 用系统浏览器打开一个 https 地址。 */
  openUrl: (url: string) => invoke<void>('open_url', { url }),
  backupList: () => invoke<BackupFile[]>('backup_list'),
  /** 一键清理旧日志和已合并 / 孤儿 worktree；dry_run 只统计。 */
  maintenanceCleanup: (options?: CleanupOptions) => invoke<CleanupReport>('maintenance_cleanup', { options: options ?? null }),
  backupNow: () => invoke<BackupFile[]>('backup_now'),
  /** 导出到 dest 下新建的一个目录。 */
  exportTickets: (dest: string) => invoke<Exported>('export_tickets', { dest }),
  detectAgents: () => invoke<Detection[]>('detect_agents'),

  settingsGet: () => invoke<Settings>('settings_get'),
  settingsSave: (settings: Settings) => invoke<Settings>('settings_save', { settings }),

  apiStatus: () => invoke<ApiStatus>('api_status'),
  memberList: () => invoke<Member[]>('member_list'),
  /** 令牌只在创建 / 重置时返回这一次。 */
  memberCreate: (name: string, role: string) => invoke<{ member: Member; token: string }>('member_create', { name, role }),
  memberUpdate: (m: Member) => invoke<Member>('member_update', { id: m.id, name: m.name, role: m.role, disabled: m.disabled }),
  memberResetToken: (id: string) => invoke<{ member: Member; token: string }>('member_reset_token', { id }),
  memberDelete: (id: string) => invoke<void>('member_delete', { id }),
  workflowList: () => invoke<Workflow[]>('workflow_list'),
  workflowSave: (id: string | null, input: WorkflowInput) => invoke<Workflow>('workflow_save', { id, input }),
  workflowDelete: (id: string) => invoke<void>('workflow_delete', { id }),
  ticketStagePass: (ticketId: string, stageId: string, note: string) =>
    invoke<StageState>('ticket_stage_pass', { ticketId, stageId, note }),
  ticketStageReject: (ticketId: string, stageId: string, reason: string, to: ReworkTarget | null) =>
    invoke<StageState>('ticket_stage_reject', { ticketId, stageId, reason, to }),
  ticketStageRun: (ticketId: string, stageId: string) => invoke<StageState>('ticket_stage_run', { ticketId, stageId }),
  ticketWorkflowSet: (ticketId: string, workflowId: string | null) => invoke<Ticket>('ticket_workflow_set', { ticketId, workflowId }),
  workflowPresets: () => invoke<WorkflowInput[]>('workflow_presets'),
  syncSourceList: () => invoke<SyncSource[]>('sync_source_list'),
  /** secret：undefined 不动现有令牌 / App Secret，空串清除。 */
  syncSourceSave: (id: string | null, input: SourceInput, secret?: string) =>
    invoke<SyncSource>('sync_source_save', { id, input, secret: secret ?? null }),
  syncSourceDelete: (id: string) => invoke<void>('sync_source_delete', { id }),
  syncRun: (id: string) => invoke<SyncReport>('sync_run', { id }),
  syncFeishuImport: (sourceId: string, url: string) =>
    invoke<{ ticket: Ticket; warnings: string[] }>('sync_feishu_import', { sourceId, url }),
  /** 把外部的新版本导入为新的 PRD 版本（已定稿的工单会先发起变更）。 */
  syncApply: (ticketId: string) => invoke<Ticket>('sync_apply', { ticketId }),
  syncDismiss: (ticketId: string) => invoke<void>('sync_dismiss', { ticketId }),
  ticketAssign: (id: string, memberId: string | null) => invoke<Ticket>('ticket_assign', { id, memberId }),
  /** 不传工单：所有还没回答的问题。 */
  questionList: (ticketId?: string) => invoke<Question[]>('question_list', { ticketId: ticketId ?? null }),
  questionAnswer: (id: string, answer: string) => invoke<Question>('question_answer', { id, answer }),
  questionDismiss: (id: string) => invoke<Question>('question_dismiss', { id }),

  projectList: () => invoke<Project[]>('project_list'),
  projectSave: (id: string | null, input: ProjectInput) => invoke<Project>('project_save', { id, input }),
  projectDelete: (id: string) => invoke<void>('project_delete', { id }),
  projectAgentDocs: (path: string) => invoke<[string, string][]>('project_agent_docs', { path }),

  providerList: () => invoke<Provider[]>('provider_list'),
  /** secret：undefined 不动现有密钥，空串清除。 */
  providerSave: (id: string | null, input: ProviderInput, secret?: string) =>
    invoke<Provider>('provider_save', { id, input, secret: secret ?? null }),
  providerDelete: (id: string) => invoke<void>('provider_delete', { id }),

  ticketList: (query?: string) => invoke<TicketSummary[]>('ticket_list', { query: query ?? null }),
  ticketGet: (id: string) => invoke<TicketDetail>('ticket_get', { id }),
  ticketCreate: (input: TicketInput) => invoke<Ticket>('ticket_create', { input }),
  ticketUpdate: (id: string, input: TicketInput) => invoke<Ticket>('ticket_update', { id, input }),
  ticketSetAgent: (id: string, agent: string | null, providerId: string | null) =>
    invoke<Ticket>('ticket_set_agent', { id, agent, providerId }),
  ticketBindProjects: (id: string, projects: TicketProject[]) => invoke<Ticket>('ticket_bind_projects', { id, projects }),
  /** origin：image 表示这一版只动了图片（贴图、替换、改效力、移除）。 */
  ticketSavePrd: (id: string, content: string, note?: string, origin?: 'edit' | 'image') =>
    invoke<PrdVersion>('ticket_save_prd', { id, content, note: note ?? null, origin: origin ?? null }),
  ticketTransition: (id: string, to: TicketStatus) => invoke<Ticket>('ticket_transition', { id, to }),
  /** 智能创建：本机规则识别出的预填内容，reasons 说明每一项的依据。 */
  ticketDraft: (markdown: string) => invoke<TicketDraft>('ticket_draft', { markdown }),
  /** 让默认 Agent 只读地分析正文；失败时界面保留本机规则的结果。 */
  ticketAnalyze: (markdown: string) => invoke<SmartAnalysis>('ticket_analyze', { markdown }),
  ticketAnalyzeCancel: () => invoke<void>('ticket_analyze_cancel'),
  readTextFile: (path: string) => invoke<string>('read_text_file', { path }),
  importDocument: (path: string) => invoke<Imported>('import_document', { path }),

  /** ticketId 为空：工单还没建，建单时认领。 */
  attachmentAdd: (ticketId: string | null, fileName: string, dataBase64: string, origin: 'prd' | 'user' = 'user') =>
    invoke<Attachment>('attachment_add', { ticketId, fileName, dataBase64, origin }),
  attachmentList: (ticketId: string) => invoke<Attachment[]>('attachment_list', { ticketId }),
  attachmentData: (id: string) => invoke<string>('attachment_data', { id }),
  attachmentDescribe: (id: string, description: string) =>
    invoke<Attachment>('attachment_describe', { id, description }),

  reviewStart: (id: string, options?: TicketRunOptions) => invoke<Run>('review_start', { id, options }),
  ticketRunConfig: (id: string, purpose: 'review' | 'split' | 'impact') => invoke<TicketRunConfig>('ticket_run_config', { id, purpose }),
  reviewSkip: (id: string) => invoke<Ticket>('review_skip', { id }),
  issuePreview: (id: string, action: 'accept' | 'ignore', note?: string) =>
    invoke<string>('issue_preview', { id, action, note: note ?? null }),
  /** action：accept 采纳 / manual 手动修改 / ignore 忽略（要理由）/ pending 待确认 / reopen 重新打开。 */
  issueResolve: (id: string, action: 'accept' | 'manual' | 'ignore' | 'pending' | 'reopen', note?: string, content?: string) =>
    invoke<Issue>('issue_resolve', { id, action, note: note ?? null, content: content ?? null }),
  questionsExport: (id: string) => invoke<string>('questions_export', { id }),
  criteriaSet: (id: string, criteria: string[]) => invoke<Ticket>('criteria_set', { id, criteria }),
  ticketFinalize: (id: string, split: boolean, options?: TicketRunOptions) => invoke<{ ticket: Ticket; run: Run | null }>('ticket_finalize', { id, split, options }),
  proposalRegenerate: (ticketId: string, options?: TicketRunOptions) => invoke<Run>('proposal_regenerate', { id: ticketId, options }),
  proposalDiscard: (proposalId: string) => invoke<void>('proposal_discard', { id: proposalId }),
  splitApply: (ticketId: string, tasks: TaskDraft[]) => invoke<Task[]>('split_apply', { id: ticketId, tasks }),
  impactApply: (ticketId: string, impacts: TaskImpact[], newTasks: TaskDraft[]) =>
    invoke<Task[]>('impact_apply', { id: ticketId, impacts, newTasks }),
  developmentPlan: (ticketId: string) => invoke<DevelopmentTaskPlan[]>('development_plan', { id: ticketId }),
  developmentStart: (ticketId: string, runtime?: Record<string, RunOverrides>) => invoke<Run[]>('development_start', { id: ticketId, runtime }),
  changeRequest: (ticketId: string, reason: string, stopRunning: boolean) =>
    invoke<Ticket>('change_request', { id: ticketId, reason, stopRunning }),

  promptTemplates: () => invoke<TemplateInfo[]>('prompt_templates'),
  promptPreview: (name: string, content: string) =>
    invoke<{ text: string; unknown_variables: string[] }>('prompt_preview', { name, content }),
  /** content 为 null 恢复默认。 */
  promptSave: (name: string, content: string | null) => invoke<TemplateInfo[]>('prompt_save', { name, content }),

  taskCreate: (input: TaskInput) => invoke<Task>('task_create', { input }),
  taskUpdate: (id: string, input: TaskInput) => invoke<Task>('task_update', { id, input }),
  taskPlan: (id: string, options: StartOptions = {}) => invoke<RunPlan>('task_plan', { id, options }),
  taskStart: (id: string, options: StartOptions = {}) => invoke<Run>('task_start', { id, options }),
  taskAccept: (id: string) => invoke<Task>('task_accept', { id }),
  taskReject: (id: string, input: RejectInput) => invoke<Task>('task_reject', { id, input }),
  taskMerge: (id: string) => invoke<Task>('task_merge', { id }),
  taskCancel: (id: string) => invoke<Task>('task_cancel', { id }),
  taskCompare: (id: string, options: CompareOption[]) => invoke<Task[]>('task_compare', { id, options }),
  taskAdopt: (id: string) => invoke<Task>('task_adopt', { id }),
  taskDiff: (id: string) => invoke<TaskDiff>('task_diff', { id }),
  /** 把子任务的分支推到远程。只在用户点了之后调用。 */
  taskPush: (id: string) => invoke<Task>('task_push', { id }),
  taskPrDraft: (id: string) => invoke<PrInput>('task_pr_draft', { id }),
  /** 分支没推过（或推过后又有新提交）会先推送，再用 gh pr create 开 PR。 */
  taskPrCreate: (id: string, input: PrInput) => invoke<Task>('task_pr_create', { id, input }),
  /** 始终开新会话；不指定 agent 时默认换一种 Agent。 */
  codeReviewStart: (taskId: string, agent?: string | null, providerId?: string | null) =>
    invoke<Run>('code_review_start', { taskId, agent: agent ?? null, providerId: providerId ?? null }),

  runList: (limit?: number) => invoke<RunRow[]>('run_list', { limit: limit ?? null }),
  runGet: (id: string, after?: number) => invoke<RunDetail>('run_get', { id, after: after ?? null }),
  runStop: (id: string) => invoke<void>('run_stop', { id }),
  runFollowup: (id: string, text: string, mode: FollowupMode) =>
    invoke<FollowupResult>('run_followup', { id, text, mode }),
  runCanSteer: (id: string) => invoke<boolean>('run_can_steer', { id }),

  /**
   * 暂停调度流：排队中的运行不再开始（Agent 委派出去的除外），已在跑的照常跑完；
   * 依赖满足后自动入队的子任务也只入队，恢复后再开始。重复调用不改最初的暂停时间。
   */
  schedulerPause: () => invoke<SchedulerStatus>('scheduler_pause'),
  /** 恢复调度流，立刻按并发上限派发排队的运行。 */
  schedulerResume: () => invoke<SchedulerStatus>('scheduler_resume'),
  schedulerStatus: () => invoke<SchedulerStatus>('scheduler_status'),

  skillsInstalled: () => invoke<InstalledSkill[]>('skills_installed'),
  skillsMarket: (query: string) => invoke<MarketSkill[]>('skills_market', { query }),
  skillsPreview: (source: string, skillId: string) => invoke<SkillPreview>('skills_preview', { source, skillId }),
  skillsInstall: (source: string, skillId: string, commit: string, targets: SkillTarget[]) =>
    invoke<string[]>('skills_install', { source, skillId, commit, targets }),
  skillsRemove: (target: SkillTarget, name: string) => invoke<void>('skills_remove', { target, name }),
  skillsCreate: (targets: SkillTarget[], name: string, description: string, body: string) =>
    invoke<void>('skills_create', { targets, name, description, body }),
  readLog: (path: string) => invoke<string>('read_log', { path }),

  statsGet: () => invoke<Stats>('stats_get'),
  uiLangSet: (lang: string) => invoke<void>('ui_lang_set', { lang }),
};

/** 订阅引擎事件；返回取消订阅的函数。 */
export function onEngine(handler: (ev: EngineEvent) => void): () => void {
  const pending = listen<EngineEvent>('tw://engine', (e) => handler(e.payload));
  return () => {
    void pending.then((off) => off());
  };
}

/** 订阅应用内更新的进度；返回取消订阅的函数。 */
export function onUpdateProgress(handler: (p: UpdateProgress) => void): () => void {
  const pending = listen<UpdateProgress>('tw://update', (e) => handler(e.payload));
  return () => {
    void pending.then((off) => off());
  };
}
