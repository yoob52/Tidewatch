-- 子任务自己的思考程度：NULL 跟随默认；单次运行时选的优先于它。
ALTER TABLE task ADD COLUMN reasoning_effort TEXT;
