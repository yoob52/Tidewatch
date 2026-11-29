-- 子任务级护栏覆盖：NULL 跟随全局设置，0 表示这个子任务不限，正数为这个子任务自己的上限。
ALTER TABLE task ADD COLUMN budget_usd_override REAL;
ALTER TABLE task ADD COLUMN budget_tokens_override INTEGER;
ALTER TABLE task ADD COLUMN stuck_minutes_override INTEGER;

-- 强制提前启动（ignore_deps）的运行：排队时不等依赖的子任务完成。
ALTER TABLE run ADD COLUMN ignore_deps INTEGER NOT NULL DEFAULT 0;
