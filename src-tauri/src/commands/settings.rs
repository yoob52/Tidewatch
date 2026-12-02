//! 设置、本地接口成员与 Prompt 模板。
use super::*;
use crate::{api_status_of, apply_api, ApiStatus};
use serde::Serialize;
use tidewatch_core::db::{self, lock};
use tidewatch_core::prompt;
use tidewatch_core::store::members::{self, Member};
use tidewatch_core::store::{attachments, settings};

#[tauri::command(async)]
pub fn settings_get(state: State) -> CmdResult<settings::Settings> {
    settings::get(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command(async)]
pub fn settings_save(state: State, settings: settings::Settings) -> CmdResult<settings::Settings> {
    let conn = lock(state.engine.db());
    // 换工作区目录时把附件带过去；带不过去就不换，否则已有的图会全部找不到
    let old = settings::get(&conn)
        .map_err(err)?
        .workspace(&state.data_dir);
    let new = settings.workspace(&state.data_dir);
    if old != new {
        attachments::carry_over(&old, &new)
            .map_err(|e| format!("附件复制到新的工作区目录时出错，目录没有更换：{e}"))?;
    }
    let saved = settings::save(&conn, &settings).map_err(err)?;
    drop(conn);
    apply_api(&state);
    Ok(saved)
}

#[derive(Serialize)]
pub struct MemberWithToken {
    member: Member,
    /// 只在创建 / 重置时返回这一次。
    token: String,
}

#[tauri::command(async)]
pub fn api_status(state: State) -> ApiStatus {
    api_status_of(&state)
}

#[tauri::command(async)]
pub fn member_list(state: State) -> CmdResult<Vec<Member>> {
    members::list(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command(async)]
pub fn member_create(state: State, name: String, role: String) -> CmdResult<MemberWithToken> {
    members::create(&lock(state.engine.db()), &name, &role)
        .map(|(member, token)| MemberWithToken { member, token })
        .map_err(err)
}

#[tauri::command(async)]
pub fn member_update(
    state: State,
    id: String,
    name: String,
    role: String,
    disabled: bool,
) -> CmdResult<Member> {
    members::update(&lock(state.engine.db()), &id, &name, &role, disabled).map_err(err)
}

#[tauri::command(async)]
pub fn member_reset_token(state: State, id: String) -> CmdResult<MemberWithToken> {
    members::reset_token(&lock(state.engine.db()), &id)
        .map(|(member, token)| MemberWithToken { member, token })
        .map_err(err)
}

#[tauri::command(async)]
pub fn member_delete(state: State, id: String) -> CmdResult<()> {
    members::delete(&lock(state.engine.db()), &id).map_err(err)
}

#[tauri::command(async)]
pub fn prompt_templates(state: State) -> CmdResult<Vec<prompt::TemplateInfo>> {
    let ov = prompt::load_overrides(&db::read(state.engine.db())).map_err(err)?;
    Ok(prompt::template_infos(&ov))
}

#[derive(Serialize)]
pub struct PromptPreview {
    text: String,
    /// 模板里写了、但这个模板不认识的变量（多半是拼错了）。
    unknown_variables: Vec<String>,
}

#[tauri::command(async)]
pub fn prompt_preview(name: String, content: String) -> CmdResult<PromptPreview> {
    Ok(PromptPreview {
        text: prompt::preview(&name, &content).map_err(err)?,
        unknown_variables: prompt::unknown_variables(&name, &content).map_err(err)?,
    })
}

/// 保存自定义模板；`content` 为空恢复默认。
#[tauri::command(async)]
pub fn prompt_save(
    state: State,
    name: String,
    content: Option<String>,
) -> CmdResult<Vec<prompt::TemplateInfo>> {
    let conn = lock(state.engine.db());
    prompt::save_override(&conn, &name, content.as_deref()).map_err(err)?;
    Ok(prompt::template_infos(
        &prompt::load_overrides(&conn).map_err(err)?,
    ))
}
