//! Skills 市场与本地 Skills。
use super::*;
use tidewatch_core::skills::{self, SkillTarget};

#[tauri::command(async)]
pub fn skills_installed() -> CmdResult<Vec<skills::InstalledSkill>> {
    skills::list_installed().map_err(err)
}

#[tauri::command]
pub async fn skills_market(query: String) -> CmdResult<Vec<skills::MarketSkill>> {
    tauri::async_runtime::spawn_blocking(move || skills::market_search(&query).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn skills_preview(source: String, skill_id: String) -> CmdResult<skills::SkillPreview> {
    tauri::async_runtime::spawn_blocking(move || skills::preview(&source, &skill_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn skills_install(
    source: String,
    skill_id: String,
    commit: Option<String>,
    targets: Vec<SkillTarget>,
) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        skills::install(&source, &skill_id, commit.as_deref(), &targets).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command(async)]
pub fn skills_remove(target: SkillTarget, name: String) -> CmdResult<()> {
    skills::remove(target, &name).map_err(err)
}

#[tauri::command(async)]
pub fn skills_create(
    targets: Vec<SkillTarget>,
    name: String,
    description: String,
    body: String,
) -> CmdResult<()> {
    skills::create(&targets, &name, &description, &body).map_err(err)
}
