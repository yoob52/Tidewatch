//! 引擎事件转成系统通知。
use tidewatch_core::db::{self, lock};
use tidewatch_core::engine::EngineEvent;
use tidewatch_core::store::settings;

pub(crate) static NOTIFY_EN: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) fn notify(app: &tauri::AppHandle, db: &db::Db, ev: &EngineEvent) {
    use tauri_plugin_notification::NotificationExt;
    let en = NOTIFY_EN.load(std::sync::atomic::Ordering::Relaxed);
    let t = |zh: &'static str, e: &'static str| if en { e } else { zh };
    let (title, body): (&str, String) = match ev {
        EngineEvent::RunFinished {
            ticket_key,
            task_title,
            status,
            failed_checks,
            ..
        } => match status.as_str() {
            "succeeded" if failed_checks.is_empty() => (
                t("等你验收", "Ready for acceptance"),
                if en {
                    format!("{ticket_key} {task_title} finished")
                } else {
                    format!("{ticket_key} {task_title} 已完成")
                },
            ),
            "succeeded" => (
                t(
                    "等你验收（检查未通过）",
                    "Ready for acceptance (checks failed)",
                ),
                if en {
                    format!(
                        "{ticket_key} {task_title}: {} failed",
                        failed_checks.join(", ")
                    )
                } else {
                    format!(
                        "{ticket_key} {task_title}：{} 没通过",
                        failed_checks.join("、")
                    )
                },
            ),
            "failed" => (
                t("运行失败", "Run failed"),
                format!("{ticket_key} {task_title}"),
            ),
            _ => return,
        },
        EngineEvent::ReviewFinished {
            ticket_key,
            ticket_title,
            issues,
            blockers,
            error,
            ..
        } => match error {
            Some(_) => (
                t("预审没有完成", "Pre-check did not finish"),
                format!("{ticket_key} {ticket_title}"),
            ),
            None if *issues == 0 => (
                t("预审完成", "Pre-check done"),
                if en {
                    format!("{ticket_key} {ticket_title}: no issues found")
                } else {
                    format!("{ticket_key} {ticket_title}：没有发现问题")
                },
            ),
            None => (
                t("预审完成，等你处理", "Pre-check done, needs you"),
                if en {
                    format!("{ticket_key} {ticket_title}: {issues} issue(s), {blockers} blocking")
                } else {
                    format!("{ticket_key} {ticket_title}：{issues} 个问题，其中 {blockers} 个阻塞")
                },
            ),
        },
        EngineEvent::CodeReviewFinished {
            ticket_key,
            task_title,
            findings,
            blockers,
            error,
            ..
        } => match error {
            Some(_) => (
                t("交叉审查没有完成", "Cross-review did not finish"),
                format!("{ticket_key} {task_title}"),
            ),
            None if *findings == 0 => (
                t("交叉审查没有发现问题", "Cross-review found no issues"),
                format!("{ticket_key} {task_title}"),
            ),
            None => (
                t("交叉审查完成", "Cross-review done"),
                if en {
                    format!("{ticket_key} {task_title}: {findings} issue(s), {blockers} blocking")
                } else {
                    format!("{ticket_key} {task_title}：{findings} 个问题，其中 {blockers} 个阻塞")
                },
            ),
        },
        EngineEvent::ProposalReady {
            ticket_key,
            ticket_title,
            kind,
            error,
            ..
        } => {
            let what = if kind == "impact" {
                t("变更影响分析", "change impact analysis")
            } else {
                t("拆分建议", "split proposal")
            };
            match error {
                Some(_) => (
                    t("没有生成出来", "Could not be generated"),
                    if en {
                        format!("The {what} for {ticket_key} {ticket_title}")
                    } else {
                        format!("{ticket_key} {ticket_title} 的{what}")
                    },
                ),
                None => (
                    t("等你确认", "Waiting for your confirmation"),
                    if en {
                        format!("The {what} for {ticket_key} {ticket_title} is ready")
                    } else {
                        format!("{ticket_key} {ticket_title} 的{what}出来了")
                    },
                ),
            }
        }
        EngineEvent::QuestionAsked {
            ticket_key, body, ..
        } => (
            t("Agent 有问题要问你", "The agent has a question"),
            format!("{ticket_key} {}", body.chars().take(80).collect::<String>()),
        ),
        EngineEvent::ApiDocReady {
            ticket_key,
            task_title,
            unblocked,
            ..
        } if *unblocked > 0 => (
            t("接口文档已产出", "API doc is ready"),
            if en {
                format!("{ticket_key} {task_title}: {unblocked} subtask(s) waiting on the doc can start")
            } else {
                format!("{ticket_key} {task_title}：{unblocked} 个等文档的子任务可以开始了")
            },
        ),
        EngineEvent::Guard {
            ticket_key,
            kind,
            message,
            ..
        } => (
            match kind.as_str() {
                "stuck" => t("Agent 可能卡住了", "The agent may be stuck"),
                "budget" => t("超出预算，已停止", "Over budget, stopped"),
                _ => t("危险命令", "Dangerous command"),
            },
            format!("{ticket_key} {message}"),
        ),
        _ => return,
    };
    if !settings::get(&lock(db))
        .map(|s| s.notifications)
        .unwrap_or(false)
    {
        return;
    }
    let _ = app
        .notification()
        .builder()
        .title(format!("{} · {title}", t("观澜", "Tidewatch")))
        .body(body)
        .show();
}
