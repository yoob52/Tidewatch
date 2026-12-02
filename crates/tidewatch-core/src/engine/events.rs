//! 运行日志：先进缓冲，由日志线程批量落库后推给界面。
use super::*;

impl Inner {
    /// 记一条运行日志：先放进缓冲，由日志线程批量落库后再推给界面。
    /// 状态和错误立刻落库，界面和接口看到运行结束时日志已经完整。
    pub(super) fn log(&self, run_id: &str, kind: &str, payload: serde_json::Value) {
        let mut pending = self.events.lock().unwrap();
        let seq = match pending.next_seq.get(run_id) {
            Some(seq) => *seq,
            None => runs::max_seq(&crate::db::read(&self.db), run_id).unwrap_or(0) + 1,
        };
        pending.next_seq.insert(run_id.to_string(), seq + 1);
        pending.rows.push(RunEventRow {
            run_id: run_id.into(),
            seq,
            ts: crate::util::now(),
            kind: kind.into(),
            payload,
        });
        let full = pending.rows.len() >= EVENT_BATCH;
        drop(pending);
        if matches!(kind, "status" | "error") {
            self.flush_events();
        } else if full {
            self.events_cv.notify_all();
        }
    }

    /// 把缓冲里的运行日志在一个事务里写进库，再推给界面。
    pub(super) fn flush_events(&self) {
        let _turn = self.flushing.lock().unwrap_or_else(|e| e.into_inner());
        let rows = std::mem::take(&mut self.events.lock().unwrap().rows);
        if rows.is_empty() {
            return;
        }
        let written = runs::add_events(&mut lock(&self.db), rows);
        {
            let mut pending = self.events.lock().unwrap();
            let PendingEvents { rows, next_seq, .. } = &mut *pending;
            next_seq.retain(|id, _| rows.iter().any(|r| &r.run_id == id));
        }
        match written {
            Ok(rows) => {
                for event in rows {
                    self.emit(EngineEvent::RunEvent { event });
                }
            }
            Err(e) => eprintln!("写入运行日志失败：{e}"),
        }
    }

    pub(super) fn event_loop(self: Arc<Self>) {
        loop {
            let closed = {
                let pending = self.events.lock().unwrap();
                let (pending, _) = self
                    .events_cv
                    .wait_timeout_while(pending, EVENT_FLUSH_INTERVAL, |p| {
                        p.rows.len() < EVENT_BATCH && !p.closed
                    })
                    .unwrap();
                pending.closed
            };
            self.flush_events();
            if closed {
                return;
            }
        }
    }
}
