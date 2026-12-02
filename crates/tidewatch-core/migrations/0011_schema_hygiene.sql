-- 删掉从未用过的表（Agent 实例管理与运行时请求的早期设计）。
DROP TABLE IF EXISTS project_agent_instance;
DROP TABLE IF EXISTS agent_instance;
DROP TABLE IF EXISTS runtime_request;

-- 旧库里可能已经留下的孤儿行：只删父行已经不存在的子行。
DELETE FROM run_event WHERE run_id NOT IN (SELECT id FROM run);
DELETE FROM test_report WHERE run_id IS NOT NULL AND run_id NOT IN (SELECT id FROM run);
DELETE FROM run_attempt WHERE run_id NOT IN (SELECT id FROM run);
DELETE FROM task_dependency
  WHERE task_id NOT IN (SELECT id FROM task) OR depends_on_task_id NOT IN (SELECT id FROM task);
DELETE FROM artifact WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM task);
DELETE FROM ticket_project
  WHERE ticket_id NOT IN (SELECT id FROM ticket) OR project_id NOT IN (SELECT id FROM project);
DELETE FROM ticket_stage WHERE ticket_id NOT IN (SELECT id FROM ticket);
DELETE FROM ticket_source
  WHERE ticket_id NOT IN (SELECT id FROM ticket) OR source_id NOT IN (SELECT id FROM sync_source);
UPDATE ticket SET assignee_id = NULL
  WHERE assignee_id IS NOT NULL AND assignee_id NOT IN (SELECT id FROM member);

-- 建表时没声明外键（SQLite 不能给已有表补外键），用触发器做级联，删父行时子行一起清掉。
CREATE TRIGGER IF NOT EXISTS run_delete_children AFTER DELETE ON run BEGIN
  DELETE FROM run_event WHERE run_id = OLD.id;
  DELETE FROM test_report WHERE run_id = OLD.id;
  DELETE FROM run_attempt WHERE run_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS task_delete_children AFTER DELETE ON task BEGIN
  DELETE FROM task_dependency WHERE task_id = OLD.id OR depends_on_task_id = OLD.id;
  DELETE FROM artifact WHERE task_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS ticket_delete_children AFTER DELETE ON ticket BEGIN
  DELETE FROM ticket_project WHERE ticket_id = OLD.id;
  DELETE FROM ticket_stage WHERE ticket_id = OLD.id;
  DELETE FROM ticket_source WHERE ticket_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS project_delete_links AFTER DELETE ON project BEGIN
  DELETE FROM ticket_project WHERE project_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS sync_source_delete_links AFTER DELETE ON sync_source BEGIN
  DELETE FROM ticket_source WHERE source_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS member_delete_unassign AFTER DELETE ON member BEGIN
  UPDATE ticket SET assignee_id = NULL WHERE assignee_id = OLD.id;
END;
