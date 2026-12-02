//! SQLite：打开、迁移。迁移为版本化 SQL 脚本，版本记录在 `PRAGMA user_version`。
use crate::Result;
pub use rusqlite::Connection;
use std::path::Path;

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/0001_init.sql"),
    include_str!("../migrations/0002_m1.sql"),
    include_str!("../migrations/0003_m2.sql"),
    include_str!("../migrations/0004_m3.sql"),
    include_str!("../migrations/0005_m3_review.sql"),
    include_str!("../migrations/0006_m4.sql"),
    include_str!("../migrations/0007_run_options.sql"),
    include_str!("../migrations/0008_task_guard.sql"),
    include_str!("../migrations/0009_task_effort.sql"),
    include_str!("../migrations/0010_workflow_profiles.sql"),
    include_str!("../migrations/0011_schema_hygiene.sql"),
];

/// 多线程共用的数据库：一个写连接（所有写和需要读到自己刚写内容的地方用 [`lock`]），
/// 加一组只读连接（[`read`]），让界面查询在 WAL 下和写并发，不用排队等写锁。
pub type Db = std::sync::Arc<Pool>;

/// 空闲时最多留几个只读连接。
const MAX_IDLE_READERS: usize = 4;

pub struct Pool {
    writer: std::sync::Mutex<Connection>,
    /// 数据库文件路径；内存库为 `None`，读也走写连接。
    path: Option<std::path::PathBuf>,
    readers: std::sync::Mutex<Vec<Connection>>,
}

pub fn shared(conn: Connection) -> Db {
    let path = conn
        .path()
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from);
    std::sync::Arc::new(Pool {
        writer: std::sync::Mutex::new(conn),
        path,
        readers: std::sync::Mutex::new(Vec::new()),
    })
}

/// 取写连接；持锁线程 panic 过也继续用（SQLite 事务自身保证一致性）。
pub fn lock(db: &Db) -> std::sync::MutexGuard<'_, Connection> {
    db.writer.lock().unwrap_or_else(|e| e.into_inner())
}

/// 取一个只读连接（看到的是最近一次提交的数据）。内存库或打不开只读连接时退回写连接。
pub fn read(db: &Db) -> Reader<'_> {
    let Some(path) = &db.path else {
        return Reader::Writer(lock(db));
    };
    let idle = db.readers.lock().unwrap_or_else(|e| e.into_inner()).pop();
    match idle.map_or_else(|| open_reader(path), Ok) {
        Ok(conn) => Reader::Pooled(db, Some(conn)),
        Err(e) => {
            eprintln!("打开只读数据库连接失败，改用写连接：{e}");
            Reader::Writer(lock(db))
        }
    }
}

fn open_reader(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "query_only", "ON")?;
    Ok(conn)
}

/// [`read`] 取到的连接，丢弃时放回池里。
pub enum Reader<'a> {
    Pooled(&'a Pool, Option<Connection>),
    Writer(std::sync::MutexGuard<'a, Connection>),
}

impl std::ops::Deref for Reader<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            Reader::Pooled(_, conn) => conn.as_ref().expect("只读连接已归还"),
            Reader::Writer(guard) => guard,
        }
    }
}

impl Drop for Reader<'_> {
    fn drop(&mut self) {
        if let Reader::Pooled(pool, conn) = self {
            if let Some(conn) = conn.take() {
                if !conn.is_autocommit() {
                    return;
                }
                let mut idle = pool.readers.lock().unwrap_or_else(|e| e.into_inner());
                if idle.len() < MAX_IDLE_READERS {
                    idle.push(conn);
                }
            }
        }
    }
}

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    init(conn)
}

pub fn open_in_memory() -> Result<Connection> {
    init(Connection::open_in_memory()?)
}

fn init(mut conn: Connection) -> Result<Connection> {
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    migrate(&mut conn)?;
    Ok(conn)
}

pub fn schema_version(conn: &Connection) -> Result<u32> {
    Ok(conn.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

pub fn sqlite_version(conn: &Connection) -> Result<String> {
    Ok(conn.query_row("SELECT sqlite_version()", [], |r| r.get(0))?)
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let current = schema_version(conn)? as usize;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as u32)?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_and_has_fts5() {
        let conn = open_in_memory().unwrap();
        assert_eq!(schema_version(&conn).unwrap() as usize, MIGRATIONS.len());
        conn.execute(
            "INSERT INTO ticket_fts (title, content, ticket_id) VALUES ('优惠券 叠加', '结算页 展示', 't1')",
            [],
        )
        .unwrap();
        let id: String = conn
            .query_row(
                "SELECT ticket_id FROM ticket_fts WHERE ticket_fts MATCH '结算页'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(id, "t1");
    }

    #[test]
    fn readers_see_committed_writes_and_cannot_write() {
        let dir = tempfile::tempdir().unwrap();
        let db = shared(open(&dir.path().join("t.db")).unwrap());
        lock(&db)
            .execute(
                "INSERT INTO setting (key, value_json) VALUES ('k', '1')",
                [],
            )
            .unwrap();
        {
            let r = read(&db);
            assert!(matches!(r, Reader::Pooled(..)));
            let v: String = r
                .query_row("SELECT value_json FROM setting WHERE key = 'k'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(v, "1");
            assert!(r.execute("DELETE FROM setting", []).is_err());
            // 读连接开着时写连接照样能写
            lock(&db)
                .execute("UPDATE setting SET value_json = '2' WHERE key = 'k'", [])
                .unwrap();
        }
        assert_eq!(db.readers.lock().unwrap().len(), 1);
        let v: String = read(&db)
            .query_row("SELECT value_json FROM setting WHERE key = 'k'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, "2");
    }

    #[test]
    fn in_memory_reads_use_the_writer() {
        let db = shared(open_in_memory().unwrap());
        assert!(matches!(read(&db), Reader::Writer(_)));
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn hygiene_drops_dead_tables_and_cleans_orphans() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..10] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", 10).unwrap();
        conn.execute_batch(
            "INSERT INTO run (id) VALUES ('r1');
             INSERT INTO run_event (run_id, seq) VALUES ('r1', 1), ('gone', 1);
             INSERT INTO task (id, ticket_id, kind, project_id, status) VALUES ('t1', 'k1', 'backend', 'p1', 'ready');
             INSERT INTO task_dependency (task_id, depends_on_task_id) VALUES ('t1', 'gone');
             INSERT INTO artifact (id, task_id) VALUES ('a1', 't1'), ('a2', 'gone');
             INSERT INTO ticket (id, key, title, type, status, assignee_id) VALUES ('k1', 'TW-1', 't', 'bug', 'draft', 'nobody');",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        for t in [
            "agent_instance",
            "project_agent_instance",
            "runtime_request",
        ] {
            let n = count(
                &conn,
                &format!("SELECT COUNT(*) FROM sqlite_master WHERE name = '{t}'"),
            );
            assert_eq!(n, 0, "{t}");
        }
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run_event"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM task_dependency"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM artifact"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM ticket WHERE assignee_id IS NULL"
            ),
            1
        );
    }

    #[test]
    fn deleting_parents_cascades_to_children() {
        let conn = open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO run (id) VALUES ('r1');
             INSERT INTO run_event (run_id, seq) VALUES ('r1', 1);
             INSERT INTO task (id, ticket_id, kind, project_id, status) VALUES ('t1', 'k1', 'backend', 'p1', 'ready'), ('t2', 'k1', 'backend', 'p1', 'ready');
             INSERT INTO task_dependency (task_id, depends_on_task_id) VALUES ('t2', 't1');
             INSERT INTO artifact (id, task_id) VALUES ('a1', 't1');
             INSERT INTO ticket (id, key, title, type, status) VALUES ('k1', 'TW-1', 't', 'bug', 'draft');
             INSERT INTO project (id, name, kind, local_path) VALUES ('p1', 'p', 'backend', '/tmp/p');
             INSERT INTO ticket_project (ticket_id, project_id, role) VALUES ('k1', 'p1', 'backend');
             DELETE FROM run WHERE id = 'r1';
             DELETE FROM task WHERE id = 't1';
             DELETE FROM project WHERE id = 'p1';",
        )
        .unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run_event"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM task_dependency"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM artifact"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM ticket_project"), 0);
    }

    #[test]
    fn reopening_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a/tidewatch.db");
        drop(open(&p).unwrap());
        let conn = open(&p).unwrap();
        assert_eq!(schema_version(&conn).unwrap() as usize, MIGRATIONS.len());
    }
}
