//! 自定义工作流：流程模板（Workflow Profile）+ 5 个挂点 + 3 类环节。
//!
//! 内置的八个状态和它们之间的转换不变（引擎依赖它们）。模板按项目 / 工单类型 / 标签 / 优先级
//! 匹配工单，建单时把模板固化成快照存在工单上，之后改模板不影响已有工单。环节挂在主干的
//! 5 个挂点上：人工闸口要人点通过或打回，AI 环节和命令门禁由引擎执行。
use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::tickets::{self, Ticket};
use super::{add_timeline, from_json, required, to_json};
use crate::{Error, Result};

/// 环节能挂的位置，按主干顺序。
pub const GATES: &[&str] = &[
    "before_review",
    "before_finalize",
    "before_develop",
    "before_merge",
    "before_done",
];
/// 命令门禁执行中时 `run_id` 里记的这一次执行的标记前缀（不是真的运行）。
pub const COMMAND_ATTEMPT: &str = "cmd-";
pub const STAGE_KINDS: &[&str] = &["human", "agent", "command"];
/// 打回时能退到的状态。
pub const REWORK_TARGETS: &[&str] = &["draft", "human_review", "developing"];
const MAX_STAGES: usize = 24;

/// 旧版本只有「定稿前」「完成前」两个挂点。
pub fn normalize_gate(gate: &str) -> &str {
    match gate {
        "finalized" => "before_finalize",
        "done" => "before_done",
        other => other,
    }
}

pub fn gate_label(gate: &str) -> &'static str {
    match normalize_gate(gate) {
        "before_review" => "预审之前",
        "before_finalize" => "定稿之前",
        "before_develop" => "开发之前",
        "before_merge" => "合并之前",
        _ => "完成之前",
    }
}

fn gate_action(gate: &str) -> &'static str {
    match normalize_gate(gate) {
        "before_review" => "提交预审或开始开发",
        "before_finalize" => "定稿",
        "before_develop" => "开始开发",
        "before_merge" => "合并子任务",
        _ => "完成",
    }
}

/// 主干上的位置；不在主干上（已取消）为 None。
fn status_order(status: &str) -> Option<usize> {
    [
        "draft",
        "ai_review",
        "human_review",
        "finalized",
        "developing",
        "acceptance",
        "done",
    ]
    .iter()
    .position(|s| *s == status)
}

/// 挂点在哪个状态下轮到。
fn gate_order(gate: &str) -> usize {
    match normalize_gate(gate) {
        "before_review" => 0,
        "before_finalize" => 2,
        "before_develop" => 3,
        "before_merge" => 4,
        _ => 5,
    }
}

/// 挂点上的环节在哪个状态下办（合并前的在开发中和验收中都能办）。
fn gate_status(gate: &str) -> &'static str {
    match normalize_gate(gate) {
        "before_review" => "draft",
        "before_finalize" => "human_review",
        "before_develop" => "finalized",
        "before_merge" => "developing",
        _ => "acceptance",
    }
}

/// 工单处在这个状态时，挂点上的环节能不能办。合并在开发中和验收中都会发生。
fn gate_active(gate: &str, status: &str) -> bool {
    match normalize_gate(gate) {
        "before_review" => status == "draft",
        "before_finalize" => status == "human_review",
        "before_develop" => status == "finalized",
        "before_merge" => matches!(status, "developing" | "acceptance"),
        _ => status == "acceptance",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Stage {
    /// 留空时保存会生成；之后改名不影响已经通过的记录。
    pub id: String,
    pub name: String,
    /// 挂点，见 [`GATES`]。
    pub gate: String,
    /// human | agent | command，空为 human。
    pub kind: String,
    /// 给通过的人看的说明（要检查什么）。
    pub hint: String,
    /// 人工闸口的检查清单。
    pub checklist: Vec<String>,
    /// 谁能通过 / 打回：空为任何人，`owner` 只有所有者，`member` 所有者和成员。
    pub approver_role: String,
    /// 打回时默认退到的状态（见 [`REWORK_TARGETS`]）；空按挂点决定。
    pub reject_to: String,
    /// AI 环节：提示词（可以用 `{{ticket}}` 等占位符）。
    pub prompt: String,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub provider_id: Option<String>,
    /// AI 环节没发现阻塞问题时自动通过；否则停下等人确认。命令门禁退出码为 0 总是自动通过。
    pub auto_pass: bool,
    /// 命令门禁：在项目目录里执行的命令。
    pub command: String,
    /// 命令 / AI 环节的超时（秒），0 为默认。
    pub timeout_secs: u64,
}

impl Stage {
    pub fn kind(&self) -> &str {
        if self.kind.is_empty() {
            "human"
        } else {
            &self.kind
        }
    }

    fn rework_target(&self) -> &str {
        if !self.reject_to.is_empty() {
            return &self.reject_to;
        }
        match normalize_gate(&self.gate) {
            "before_review" => "draft",
            "before_finalize" | "before_develop" => "human_review",
            _ => "developing",
        }
    }
}

/// 流程级策略；不填继承全局设置。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Strategy {
    /// 允许跳过预审与定稿，从草稿直接开始开发（Bug 默认允许）。
    pub skip_review: Option<bool>,
    pub auto_develop: Option<bool>,
    pub auto_cross_review: Option<bool>,
    pub auto_done: Option<bool>,
    pub default_permission: Option<String>,
    pub default_agent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowConfig {
    /// 匹配规则：每一项为空表示不限，填了的都要满足。
    pub ticket_types: Vec<String>,
    pub project_ids: Vec<String>,
    /// 工单带其中任何一个标签就算匹配。
    pub labels: Vec<String>,
    pub priorities: Vec<String>,
    /// 多个模板都匹配时选数字大的；一样大选先建的。
    pub priority: i64,
    /// 挂点 -> serial（顺序，默认）| parallel（同时办，都通过才放行）。
    pub gate_modes: BTreeMap<String, String>,
    pub stages: Vec<Stage>,
    /// 子任务全部合并后自动完成工单。关掉后要有人手动点完成。（`strategy.auto_done` 优先）
    pub auto_done: bool,
    pub strategy: Strategy,
}

impl Default for WorkflowConfig {
    fn default() -> Self {
        WorkflowConfig {
            ticket_types: vec![],
            project_ids: vec![],
            labels: vec![],
            priorities: vec![],
            priority: 0,
            gate_modes: BTreeMap::new(),
            stages: vec![],
            auto_done: true,
            strategy: Strategy::default(),
        }
    }
}

impl WorkflowConfig {
    fn parallel(&self, gate: &str) -> bool {
        self.gate_modes.get(gate).is_some_and(|m| m == "parallel")
    }

    /// 旧数据的挂点名换成新的。
    fn normalized(mut self) -> Self {
        for s in &mut self.stages {
            s.gate = normalize_gate(&s.gate).to_string();
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub config: WorkflowConfig,
    pub enabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowInput {
    pub name: String,
    pub config: WorkflowConfig,
    pub enabled: bool,
}

/// 工单建单时固化的模板。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkflowSnapshot {
    pub id: String,
    pub name: String,
    pub config: WorkflowConfig,
    pub taken_at: String,
}

/// 一个环节在某张工单上的情况。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StageState {
    pub id: String,
    pub name: String,
    pub gate: String,
    pub kind: String,
    pub hint: String,
    pub checklist: Vec<String>,
    pub approver_role: String,
    /// pending | running | passed | rejected
    pub status: String,
    pub passed_at: Option<String>,
    /// 最后一次变化（通过 / 打回 / 开始执行）的时间。
    pub decided_at: Option<String>,
    pub actor: Option<String>,
    pub note: Option<String>,
    /// AI / 命令环节的输出摘要。
    pub output: Option<String>,
    pub run_id: Option<String>,
    /// 现在轮到它：工单在对应的状态，顺序挂点上前面的环节都通过了。
    pub current: bool,
}

/// 这张工单实际生效的策略。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Effective {
    pub skip_review: bool,
    pub auto_develop: bool,
    pub auto_cross_review: bool,
    pub auto_done: bool,
    pub default_permission: String,
    pub default_agent: String,
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Workflow> {
    Ok(Workflow {
        id: r.get(0)?,
        name: r.get(1)?,
        config: from_json::<WorkflowConfig>(r.get(2)?).normalized(),
        enabled: r.get::<_, i64>(3)? != 0,
        created_at: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
    })
}

const COLS: &str = "id, name, config_json, enabled, created_at";

pub fn list(conn: &Connection) -> Result<Vec<Workflow>> {
    let mut st = conn.prepare(&format!(
        "SELECT {COLS} FROM workflow ORDER BY created_at, id"
    ))?;
    let v = st.query_map([], row)?.collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

pub fn get(conn: &Connection, id: &str) -> Result<Workflow> {
    conn.query_row(
        &format!("SELECT {COLS} FROM workflow WHERE id = ?1"),
        [id],
        row,
    )
    .optional()?
    .ok_or_else(|| Error::NotFound(format!("工作流不存在：{id}")))
}

fn matches(w: &Workflow, t: &Ticket) -> bool {
    let c = &w.config;
    w.enabled
        && (c.ticket_types.is_empty() || c.ticket_types.contains(&t.kind))
        && (c.project_ids.is_empty()
            || t.projects
                .iter()
                .any(|p| c.project_ids.contains(&p.project_id)))
        && (c.labels.is_empty() || t.labels.iter().any(|l| c.labels.contains(l)))
        && (c.priorities.is_empty() || c.priorities.contains(&t.priority))
}

/// 这张工单按规则会命中的模板。
pub fn match_for(conn: &Connection, t: &Ticket) -> Result<Option<Workflow>> {
    let mut best: Option<Workflow> = None;
    for w in list(conn)?.into_iter().filter(|w| matches(w, t)) {
        if best
            .as_ref()
            .is_none_or(|b| w.config.priority > b.config.priority)
        {
            best = Some(w);
        }
    }
    Ok(best)
}

/// 这类工单按规则会命中的模板（只看类型）。
pub fn for_kind(conn: &Connection, kind: &str) -> Result<Option<Workflow>> {
    Ok(list(conn)?
        .into_iter()
        .filter(|w| w.enabled && w.config.ticket_types.iter().any(|t| t == kind))
        .fold(None, |best: Option<Workflow>, w| match best {
            Some(b) if b.config.priority >= w.config.priority => Some(b),
            _ => Some(w),
        }))
}

fn check(input: &WorkflowInput) -> Result<(String, WorkflowConfig)> {
    let name = required(&input.name, "名称")?;
    let mut c = input.config.clone().normalized();
    for list in [
        &mut c.ticket_types,
        &mut c.project_ids,
        &mut c.labels,
        &mut c.priorities,
    ] {
        *list = list
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        list.sort();
        list.dedup();
    }
    if let Some(bad) = c
        .ticket_types
        .iter()
        .find(|t| !tickets::TYPES.contains(&t.as_str()))
    {
        return Err(Error::invalid(format!("未知工单类型：{bad}")));
    }
    for (gate, mode) in &c.gate_modes {
        if !GATES.contains(&gate.as_str()) || !matches!(mode.as_str(), "serial" | "parallel") {
            return Err(Error::invalid(format!("挂点设置无效：{gate} = {mode}")));
        }
    }
    if let Some(a) = &c.strategy.default_agent {
        crate::agent::AgentKind::parse(a)?;
    }
    if c.stages.len() > MAX_STAGES {
        return Err(Error::invalid(format!("环节最多 {MAX_STAGES} 个。")));
    }
    let mut seen: Vec<String> = vec![];
    for s in &mut c.stages {
        s.name = required(&s.name, "环节名称")?;
        if seen.contains(&s.name) {
            return Err(Error::invalid(format!("环节名称重复：{}", s.name)));
        }
        seen.push(s.name.clone());
        if !GATES.contains(&s.gate.as_str()) {
            return Err(Error::invalid(format!(
                "环节「{}」要选挂在哪里：预审、定稿、开发、合并或完成之前。",
                s.name
            )));
        }
        if s.kind.is_empty() {
            s.kind = "human".into();
        }
        if !STAGE_KINDS.contains(&s.kind.as_str()) {
            return Err(Error::invalid(format!(
                "环节「{}」类型无效：{}",
                s.name, s.kind
            )));
        }
        if !matches!(s.approver_role.as_str(), "" | "owner" | "member") {
            return Err(Error::invalid(format!(
                "环节「{}」的审批角色只能是所有者或成员。",
                s.name
            )));
        }
        if !s.reject_to.is_empty() && !REWORK_TARGETS.contains(&s.reject_to.as_str()) {
            return Err(Error::invalid(format!(
                "环节「{}」只能打回到草稿、人工审核或开发中。",
                s.name
            )));
        }
        s.hint = s.hint.trim().to_string();
        s.checklist = s
            .checklist
            .iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();
        s.command = s.command.trim().to_string();
        s.prompt = s.prompt.trim().to_string();
        match s.kind.as_str() {
            "command" if s.command.is_empty() => {
                return Err(Error::invalid(format!("命令门禁「{}」要填命令。", s.name)));
            }
            "agent" if s.prompt.is_empty() => {
                return Err(Error::invalid(format!("AI 环节「{}」要填提示词。", s.name)));
            }
            _ => {}
        }
        if let Some(a) = s.agent.as_ref().filter(|a| !a.is_empty()) {
            crate::agent::AgentKind::parse(a)?;
        }
        if s.id.trim().is_empty() {
            s.id = crate::util::new_id();
        }
    }
    Ok((name, c))
}

pub fn create(conn: &Connection, input: WorkflowInput) -> Result<Workflow> {
    let (name, config) = check(&input)?;
    let id = crate::util::new_id();
    conn.execute(
        "INSERT INTO workflow (id, name, config_json, enabled, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![id, name, to_json(&config), input.enabled, crate::util::now()],
    )?;
    get(conn, &id)
}

/// 改模板只影响之后建的工单（和手动换成这个模板的工单）；已有工单按自己的快照走。
pub fn update(conn: &Connection, id: &str, input: WorkflowInput) -> Result<Workflow> {
    get(conn, id)?;
    let (name, config) = check(&input)?;
    conn.execute(
        "UPDATE workflow SET name = ?2, config_json = ?3, enabled = ?4 WHERE id = ?1",
        rusqlite::params![id, name, to_json(&config), input.enabled],
    )?;
    get(conn, id)
}

/// 删模板不动已有工单的快照和环节记录。
pub fn delete(conn: &Connection, id: &str) -> Result<()> {
    get(conn, id)?;
    conn.execute("DELETE FROM workflow WHERE id = ?1", [id])?;
    Ok(())
}

/// 内置的预设模板（不会自动启用，给用户复制修改）。
pub fn presets() -> Vec<WorkflowInput> {
    let stage = |name: &str, gate: &str, kind: &str| Stage {
        name: name.into(),
        gate: gate.into(),
        kind: kind.into(),
        ..Default::default()
    };
    vec![
        WorkflowInput {
            name: "标准需求流".into(),
            enabled: false,
            config: WorkflowConfig {
                ticket_types: vec![
                    "feature_backend".into(),
                    "feature_frontend".into(),
                    "feature_mixed".into(),
                ],
                stages: vec![
                    Stage {
                        checklist: vec!["接口与数据结构已确认".into(), "验收标准可测试".into()],
                        ..stage("设计评审", "before_finalize", "human")
                    },
                    Stage {
                        hint: "子任务拆分和排期合理".into(),
                        ..stage("拆分复核", "before_develop", "human")
                    },
                ],
                ..Default::default()
            },
        },
        WorkflowInput {
            name: "Bug/热修复快速流".into(),
            enabled: false,
            config: WorkflowConfig {
                ticket_types: vec!["bug".into()],
                labels: vec![],
                priority: 10,
                strategy: Strategy {
                    skip_review: Some(true),
                    auto_develop: Some(true),
                    ..Default::default()
                },
                stages: vec![Stage {
                    reject_to: "developing".into(),
                    hint: "复现步骤已验证修复".into(),
                    ..stage("修复确认", "before_done", "human")
                }],
                ..Default::default()
            },
        },
        WorkflowInput {
            name: "核心模块强审流".into(),
            enabled: false,
            config: WorkflowConfig {
                labels: vec!["core".into(), "security".into()],
                priority: 20,
                strategy: Strategy {
                    auto_develop: Some(false),
                    auto_cross_review: Some(true),
                    ..Default::default()
                },
                gate_modes: BTreeMap::from([("before_finalize".into(), "parallel".into())]),
                stages: vec![
                    Stage {
                        approver_role: "owner".into(),
                        ..stage("架构评审", "before_finalize", "human")
                    },
                    stage("安全评审", "before_finalize", "human"),
                    Stage {
                        prompt:
                            "审查这次改动的安全风险（注入、越权、敏感信息泄露），列出阻塞问题。"
                                .into(),
                        auto_pass: true,
                        ..stage("AI 安全审查", "before_merge", "agent")
                    },
                    Stage {
                        approver_role: "owner".into(),
                        ..stage("发布审批", "before_done", "human")
                    },
                ],
                ..Default::default()
            },
        },
    ]
}

/// 给工单定下模板并固化快照：`manual` 为空时按规则匹配。没有匹配时记下"没有模板"。
pub fn assign(conn: &Connection, ticket_id: &str, manual: Option<&str>) -> Result<()> {
    let t = tickets::get(conn, ticket_id)?;
    let w = match manual.filter(|m| !m.trim().is_empty()) {
        Some(id) => Some(get(conn, id.trim())?),
        None => match_for(conn, &t)?,
    };
    let snapshot = w.as_ref().map(|w| WorkflowSnapshot {
        id: w.id.clone(),
        name: w.name.clone(),
        config: w.config.clone(),
        taken_at: crate::util::now(),
    });
    conn.execute(
        "UPDATE ticket SET workflow_id = ?2, workflow_snapshot_json = ?3 WHERE id = ?1",
        rusqlite::params![
            t.id,
            w.as_ref().map(|w| w.id.clone()),
            serde_json::to_string(&snapshot).unwrap_or_else(|_| "null".into())
        ],
    )?;
    Ok(())
}

/// 两个环节定义是不是同一个检查：只比检查真正用到的字段。
/// 名字只进 AI 提示词，说明只给人工审批看。
fn same_check(a: &Stage, b: &Stage) -> bool {
    let keep = |on: bool, v: &String| if on { v.clone() } else { String::new() };
    let plain = |s: &Stage| Stage {
        name: keep(s.kind() == "agent", &s.name),
        hint: keep(s.kind() == "human", &s.hint),
        ..s.clone()
    };
    a.id == b.id && plain(a) == plain(b)
}

/// 手动给工单换模板（`None` 重新按规则匹配）。已完成 / 已取消的不能换。
pub fn set_ticket_workflow(
    conn: &Connection,
    ticket_id: &str,
    workflow_id: Option<&str>,
) -> Result<Ticket> {
    let t = tickets::get(conn, ticket_id)?;
    if matches!(t.status.as_str(), "done" | "cancelled") {
        return Err(Error::invalid(format!(
            "工单处于「{}」，不能再换工作流。",
            crate::workflow::ticket_status_label(&t.status)
        )));
    }
    if t.status != "draft" && actor_role(conn)?.is_some_and(|r| r != "owner") {
        return Err(Error::invalid("工单已经开始流转，只有所有者能换工作流。"));
    }
    let old = snapshot_of(conn, &t)?
        .map(|s| s.config.stages)
        .unwrap_or_default();
    assign(conn, &t.id, workflow_id)?;
    let after = tickets::get(conn, &t.id)?;
    let snap = snapshot_of(conn, &after)?;
    let new = snap
        .as_ref()
        .map(|s| s.config.stages.clone())
        .unwrap_or_default();
    // 环节定义变了（或换成别的模板）的记录作废，免得旧结果顶替新检查
    for r in records(conn, &t.id)? {
        let same = old
            .iter()
            .find(|s| s.id == r.stage_id)
            .is_some_and(|o| new.iter().any(|n| same_check(o, n)));
        if !same {
            conn.execute(
                "DELETE FROM ticket_stage WHERE ticket_id = ?1 AND stage_id = ?2",
                [&t.id, &r.stage_id],
            )?;
        }
    }
    let name = snap.map(|s| s.name);
    add_timeline(
        conn,
        &t.id,
        "workflow_set",
        serde_json::json!({ "workflow_id": after.workflow_id, "name": name }),
    )?;
    Ok(after)
}

/// 工单所用模板的快照。迁移前建的工单没有快照，按现在的规则匹配。
pub fn snapshot_of(conn: &Connection, t: &Ticket) -> Result<Option<WorkflowSnapshot>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT workflow_snapshot_json FROM ticket WHERE id = ?1",
            [&t.id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    match raw {
        Some(s) => Ok(serde_json::from_str::<Option<WorkflowSnapshot>>(&s)
            .ok()
            .flatten()
            .map(|mut s| {
                s.config = s.config.normalized();
                s
            })),
        None => Ok(match_for(conn, t)?.map(|w| WorkflowSnapshot {
            id: w.id,
            name: w.name,
            config: w.config,
            taken_at: String::new(),
        })),
    }
}

/// 这张工单实际生效的策略：模板里填了的优先，其余跟全局设置。
pub fn effective(conn: &Connection, t: &Ticket) -> Result<Effective> {
    let st = super::settings::get(conn)?;
    let snap = snapshot_of(conn, t)?;
    let c = snap.as_ref().map(|s| &s.config);
    let s = c.map(|c| c.strategy.clone()).unwrap_or_default();
    Ok(Effective {
        skip_review: s.skip_review.unwrap_or(t.kind == "bug"),
        auto_develop: s.auto_develop.unwrap_or(st.auto_develop),
        auto_cross_review: s.auto_cross_review.unwrap_or(st.auto_cross_review),
        auto_done: s.auto_done.unwrap_or_else(|| c.is_none_or(|c| c.auto_done)),
        default_permission: s
            .default_permission
            .filter(|p| !p.is_empty())
            .unwrap_or(st.default_permission),
        default_agent: s
            .default_agent
            .filter(|a| !a.is_empty())
            .unwrap_or(st.default_agent),
    })
}

/// 工单快照里的环节定义。
pub fn stage_def(conn: &Connection, t: &Ticket, stage_id: &str) -> Result<Stage> {
    snapshot_of(conn, t)?
        .and_then(|s| s.config.stages.into_iter().find(|s| s.id == stage_id))
        .ok_or_else(|| Error::NotFound("这张工单没有这个环节。".into()))
}

struct Record {
    stage_id: String,
    at: String,
    actor: Option<String>,
    note: Option<String>,
    status: String,
    run_id: Option<String>,
    output: Option<String>,
}

fn records(conn: &Connection, ticket_id: &str) -> Result<Vec<Record>> {
    let mut st = conn.prepare(
        "SELECT stage_id, passed_at, actor, note, status, run_id, output FROM ticket_stage WHERE ticket_id = ?1",
    )?;
    let v = st
        .query_map([ticket_id], |r| {
            Ok(Record {
                stage_id: r.get(0)?,
                at: r.get(1)?,
                actor: r.get(2)?,
                note: r.get(3)?,
                status: r.get(4)?,
                run_id: r.get(5)?,
                output: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

/// 这张工单要过的环节（按顺序）。允许跳过预审的工单不经过定稿，定稿前的环节对它不适用。
pub fn stages_of(conn: &Connection, t: &Ticket) -> Result<Vec<StageState>> {
    let Some(snap) = snapshot_of(conn, t)? else {
        return Ok(vec![]);
    };
    let skip_review = effective(conn, t)?.skip_review;
    let recs = records(conn, &t.id)?;
    let mut out: Vec<StageState> = vec![];
    let mut defs = snap.config.stages.clone();
    // 按主干顺序；同一挂点保持配置里的顺序
    defs.sort_by_key(|s| gate_order(&s.gate));
    for s in defs {
        if skip_review && s.gate == "before_finalize" {
            continue;
        }
        let rec = recs.iter().find(|r| r.stage_id == s.id);
        let status = rec.map_or("pending", |r| r.status.as_str()).to_string();
        let blocked = !snap.config.parallel(&s.gate)
            && out.iter().any(|o| o.gate == s.gate && o.status != "passed");
        let current = matches!(status.as_str(), "pending" | "rejected")
            && !blocked
            && gate_active(&s.gate, &t.status);
        out.push(StageState {
            current,
            passed_at: rec.filter(|r| r.status == "passed").map(|r| r.at.clone()),
            decided_at: rec.map(|r| r.at.clone()),
            actor: rec.and_then(|r| r.actor.clone()),
            note: rec.and_then(|r| r.note.clone()),
            output: rec.and_then(|r| r.output.clone()),
            run_id: rec
                .and_then(|r| r.run_id.clone())
                .filter(|r| !r.starts_with(COMMAND_ATTEMPT)),
            status,
            kind: s.kind().to_string(),
            id: s.id,
            name: s.name,
            gate: s.gate,
            hint: s.hint,
            checklist: s.checklist,
            approver_role: s.approver_role,
        });
    }
    Ok(out)
}

/// 挂点 `gate` 上还没通过的环节。
pub fn pending(conn: &Connection, t: &Ticket, gate: &str) -> Result<Vec<StageState>> {
    let gate = normalize_gate(gate);
    Ok(stages_of(conn, t)?
        .into_iter()
        .filter(|s| s.gate == gate && s.status != "passed")
        .collect())
}

/// 还有环节没通过时不让过 `gate`。
pub fn check_gate(conn: &Connection, t: &Ticket, gate: &str) -> Result<()> {
    let waiting = pending(conn, t, gate)?;
    if waiting.is_empty() {
        return Ok(());
    }
    let names: Vec<String> = waiting.iter().map(|s| format!("「{}」", s.name)).collect();
    Err(Error::invalid(format!(
        "还有环节没有通过：{}。通过之后才能{}。",
        names.join("、"),
        gate_action(gate)
    )))
}

/// 子任务全部合并后能不能自动完成工单。
pub fn can_auto_done(conn: &Connection, t: &Ticket) -> Result<bool> {
    Ok(effective(conn, t)?.auto_done && pending(conn, t, "before_done")?.is_empty())
}

/// 当前操作人的角色；本机操作为 `None`。只知道名字时按同名成员里权限最低的算。
fn actor_role(conn: &Connection) -> Result<Option<String>> {
    let Some(actor) = super::current_actor() else {
        return Ok(None);
    };
    if let Some(role) = super::current_role() {
        return Ok(Some(role));
    }
    let roles: Vec<String> = super::members::list(conn)?
        .into_iter()
        .filter(|m| m.name == actor)
        .map(|m| m.role)
        .collect();
    let role = if roles.is_empty() {
        ""
    } else if roles.iter().all(|r| r == "owner") {
        "owner"
    } else if roles
        .iter()
        .all(|r| matches!(r.as_str(), "owner" | "member"))
    {
        "member"
    } else {
        "viewer"
    };
    Ok(Some(role.to_string()))
}

/// 当前操作人能不能审批这个环节。本机操作（没有成员身份）视为所有者。
fn check_approver(conn: &Connection, s: &StageState) -> Result<()> {
    if s.approver_role.is_empty() {
        return Ok(());
    }
    let Some(role) = actor_role(conn)? else {
        return Ok(());
    };
    let ok = match s.approver_role.as_str() {
        "owner" => role == "owner",
        _ => matches!(role.as_str(), "owner" | "member"),
    };
    if ok {
        Ok(())
    } else {
        Err(Error::invalid(format!(
            "环节「{}」只有{}能审批。",
            s.name,
            if s.approver_role == "owner" {
                "所有者"
            } else {
                "所有者或成员"
            }
        )))
    }
}

fn current_stage(conn: &Connection, t: &Ticket, stage_id: &str) -> Result<StageState> {
    let s = stages_of(conn, t)?
        .into_iter()
        .find(|s| s.id == stage_id)
        .ok_or_else(|| Error::NotFound("这张工单没有这个环节。".into()))?;
    if s.status == "passed" || s.current {
        return Ok(s);
    }
    if s.status == "running" {
        return Err(Error::invalid(format!("环节「{}」正在执行。", s.name)));
    }
    Err(Error::invalid(if !gate_active(&s.gate, &t.status) {
        format!(
            "环节「{}」挂在{}，要在工单「{}」时办，工单现在是「{}」。",
            s.name,
            gate_label(&s.gate),
            crate::workflow::ticket_status_label(gate_status(&s.gate)),
            crate::workflow::ticket_status_label(&t.status)
        )
    } else {
        format!("环节「{}」前面还有环节没有通过。", s.name)
    }))
}

/// 记下环节的状态（覆盖之前的记录）。
pub fn record(
    conn: &Connection,
    ticket_id: &str,
    stage_id: &str,
    status: &str,
    note: Option<&str>,
    output: Option<&str>,
    run_id: Option<&str>,
) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO ticket_stage (ticket_id, stage_id, passed_at, actor, note, status, output, run_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            ticket_id,
            stage_id,
            crate::util::now(),
            super::current_actor(),
            note.map(str::trim).filter(|n| !n.is_empty()),
            status,
            output,
            run_id
        ],
    )?;
    Ok(())
}

fn state_of(conn: &Connection, ticket_id: &str, stage_id: &str) -> Result<StageState> {
    stages_of(conn, &tickets::get(conn, ticket_id)?)?
        .into_iter()
        .find(|x| x.id == stage_id)
        .ok_or_else(|| Error::NotFound("这张工单没有这个环节。".into()))
}

/// 通过一个环节。要轮到它才行：工单在对应的状态，顺序挂点上前面的环节都通过了。
pub fn pass(conn: &Connection, ticket_id: &str, stage_id: &str, note: &str) -> Result<StageState> {
    let t = tickets::get(conn, ticket_id)?;
    let s = current_stage(conn, &t, stage_id)?;
    if s.status == "passed" {
        return Ok(s);
    }
    check_approver(conn, &s)?;
    record(
        conn,
        &t.id,
        &s.id,
        "passed",
        Some(note),
        s.output.as_deref(),
        s.run_id.as_deref(),
    )?;
    add_timeline(
        conn,
        &t.id,
        "stage_passed",
        serde_json::json!({ "stage": s.name, "gate": s.gate, "note": note.trim() }),
    )?;
    state_of(conn, &t.id, stage_id)
}

/// 打回：记下原因，工单退到 `to`（不填用环节配置的或挂点默认的），后面的环节要重新过。
pub fn reject(
    conn: &mut Connection,
    ticket_id: &str,
    stage_id: &str,
    reason: &str,
    to: Option<&str>,
) -> Result<StageState> {
    let t = tickets::get(conn, ticket_id)?;
    let s = current_stage(conn, &t, stage_id)?;
    if s.status == "passed" {
        return Err(Error::invalid(format!("环节「{}」已经通过了。", s.name)));
    }
    check_approver(conn, &s)?;
    let reason = required(reason, "打回原因")?;
    let def = stage_def(conn, &t, stage_id)?;
    let target = to
        .filter(|x| !x.is_empty())
        .unwrap_or(def.rework_target())
        .to_string();
    if !REWORK_TARGETS.contains(&target.as_str()) {
        return Err(Error::invalid("只能打回到草稿、人工审核或开发中。"));
    }
    if status_order(&target) > status_order(&t.status) {
        return Err(Error::invalid(format!(
            "工单现在是「{}」，不能打回到后面的「{}」。",
            crate::workflow::ticket_status_label(&t.status),
            crate::workflow::ticket_status_label(&target)
        )));
    }
    rework(
        conn,
        &t,
        &target,
        &format!("环节「{}」打回：{reason}", s.name),
    )?;
    record(
        conn,
        &t.id,
        &s.id,
        "rejected",
        Some(&reason),
        s.output.as_deref(),
        s.run_id.as_deref(),
    )?;
    add_timeline(
        conn,
        &t.id,
        "stage_rejected",
        serde_json::json!({ "stage": s.name, "gate": s.gate, "reason": reason, "to": target }),
    )?;
    state_of(conn, &t.id, stage_id)
}

/// 返工：把工单退回到 `to`。
fn rework(conn: &mut Connection, t: &Ticket, to: &str, reason: &str) -> Result<()> {
    if t.status == to {
        return Ok(());
    }
    match (t.status.as_str(), to) {
        ("finalized" | "developing", "human_review") => {
            tickets::request_change(conn, &t.id, reason)?;
        }
        ("ai_review" | "human_review", "draft") => {
            let tx = conn.transaction()?;
            tx.execute(
                "UPDATE ticket SET status = 'draft', updated_at = ?2 WHERE id = ?1",
                rusqlite::params![t.id, crate::util::now()],
            )?;
            add_timeline(
                &tx,
                &t.id,
                "status",
                serde_json::json!({ "from": t.status, "to": "draft" }),
            )?;
            reset(&tx, t, "draft")?;
            tx.commit()?;
        }
        _ => {
            tickets::transition(conn, &t.id, to)?;
        }
    }
    Ok(())
}

/// 工单从 `t.status` 退回到 `to`：退回点及之后的挂点要重新过。往前走不清。
pub fn reset(conn: &Connection, t: &Ticket, to: &str) -> Result<()> {
    let (Some(from), Some(to)) = (status_order(&t.status), status_order(to)) else {
        return Ok(());
    };
    if to >= from {
        return Ok(());
    }
    let Some(snap) = snapshot_of(conn, t)? else {
        return Ok(());
    };
    for s in snap
        .config
        .stages
        .iter()
        .filter(|s| gate_order(&s.gate) >= to)
    {
        conn.execute(
            "DELETE FROM ticket_stage WHERE ticket_id = ?1 AND stage_id = ?2",
            [&t.id, &s.id],
        )?;
    }
    Ok(())
}

/// 启动时把上次没跑完的环节记成没通过，可以重跑。还在排队的 AI 环节照常等它的运行。
pub fn recover_running(conn: &Connection) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE ticket_stage SET status = 'rejected', note = '应用重启，执行被中断，可以重跑。', passed_at = ?1
         WHERE status = 'running'
           AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM run WHERE status = 'queued'))",
        [crate::util::now()],
    )?)
}

/// AI 环节输出的结论：最后一个非空行写的 `VERDICT: PASS` / `VERDICT: BLOCK`。
pub fn verdict(output: &str) -> Option<bool> {
    let last = output.lines().rev().find(|l| !l.trim().is_empty())?;
    match last.trim().trim_matches(|c| c == '`' || c == '*').trim() {
        "VERDICT: PASS" => Some(true),
        "VERDICT: BLOCK" => Some(false),
        _ => None,
    }
}

/// 现在轮到、由引擎执行的环节（AI / 命令，还没开始执行的）。
pub fn runnable(conn: &Connection, t: &Ticket) -> Result<Vec<Stage>> {
    let ids: Vec<String> = stages_of(conn, t)?
        .into_iter()
        .filter(|s| {
            s.current && s.status == "pending" && s.decided_at.is_none() && s.kind != "human"
        })
        .map(|s| s.id)
        .collect();
    let Some(snap) = snapshot_of(conn, t)? else {
        return Ok(vec![]);
    };
    Ok(snap
        .config
        .stages
        .into_iter()
        .filter(|s| ids.contains(&s.id))
        .collect())
}

/// 每张正在等某个环节的工单：`(工单 id, 环节名)`。给看板用。
pub fn waiting(conn: &Connection) -> Result<Vec<(String, String)>> {
    let mut out = vec![];
    for t in tickets::list(conn, None)? {
        if matches!(t.status.as_str(), "done" | "cancelled") {
            continue;
        }
        if let Some(s) = stages_of(conn, &t)?.into_iter().find(|s| s.current) {
            out.push((t.id, s.name));
        }
    }
    Ok(out)
}
