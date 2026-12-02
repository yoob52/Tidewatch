//! 项目与 Provider。
use super::*;
use tidewatch_core::db::{self, lock};
use tidewatch_core::provider;
use tidewatch_core::store::{projects, providers};

#[tauri::command(async)]
pub fn project_list(state: State) -> CmdResult<Vec<projects::Project>> {
    projects::list(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command]
pub async fn project_save(
    state: State<'_>,
    id: Option<String>,
    input: projects::ProjectInput,
) -> CmdResult<projects::Project> {
    blocking(state, move |e| {
        let conn = lock(e.db());
        match id {
            Some(id) => projects::update(&conn, &id, input),
            None => projects::create(&conn, input),
        }
    })
    .await
}

#[tauri::command(async)]
pub fn project_delete(state: State, id: String) -> CmdResult<()> {
    projects::delete(&lock(state.engine.db()), &id).map_err(err)
}

/// 仓库根目录的 AGENTS.md / CLAUDE.md，供导入为上下文卡片。
#[tauri::command(async)]
pub fn project_agent_docs(path: String) -> Vec<(String, String)> {
    projects::read_agent_docs(&path)
}

#[tauri::command(async)]
pub fn provider_list(state: State) -> CmdResult<Vec<providers::Provider>> {
    providers::list(&db::read(state.engine.db())).map_err(err)
}

/// `secret`：不传 = 不动现有密钥；空串 = 清除；其它 = 存入凭据管理器。
#[tauri::command(async)]
pub fn provider_save(
    state: State,
    id: Option<String>,
    input: providers::ProviderInput,
    secret: Option<String>,
) -> CmdResult<providers::Provider> {
    let conn = lock(state.engine.db());
    let p = match id {
        Some(id) => providers::update(&conn, &id, input),
        None => providers::create(&conn, input),
    }
    .map_err(err)?;
    match secret {
        Some(s) => {
            providers::store_secret(&conn, state.engine.secrets(), &p.id, Some(&s)).map_err(err)
        }
        None => Ok(p),
    }
}

/// Claude Code / Codex 各自能不能直接用这个协议的 Provider；不能时给出 LiteLLM 桥接的配置示例。
/// 只看表单里的协议、地址和模型，不读密钥。
#[tauri::command(async)]
pub fn provider_compat(
    name: String,
    protocol: String,
    base_url: Option<String>,
    default_model: Option<String>,
) -> CmdResult<Vec<provider::Compat>> {
    Ok(provider::compatibility(&provider::ProviderConfig {
        name,
        protocol: provider::Protocol::parse(&protocol).map_err(err)?,
        base_url,
        default_model,
        small_model: None,
        extra_env: vec![],
    }))
}

#[tauri::command(async)]
pub fn provider_delete(state: State, id: String) -> CmdResult<()> {
    let conn = lock(state.engine.db());
    providers::delete(&conn, &id).map_err(err)?;
    state
        .engine
        .secrets()
        .delete(&providers::secret_name(&id))
        .map_err(err)
}
