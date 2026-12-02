-- 工作流模板：工单建单时固化所用的模板和环节快照，之后改模板不影响它。
ALTER TABLE ticket ADD COLUMN workflow_id TEXT;
ALTER TABLE ticket ADD COLUMN workflow_snapshot_json TEXT;

-- 环节记录不只是"通过"：pending / running / passed / rejected。passed_at 记最后一次变化的时间。
ALTER TABLE ticket_stage ADD COLUMN status TEXT NOT NULL DEFAULT 'passed';
ALTER TABLE ticket_stage ADD COLUMN run_id TEXT;
ALTER TABLE ticket_stage ADD COLUMN output TEXT;
