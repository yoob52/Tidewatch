// 审核 / 子任务 / 验收三个阶段的正文：全局工作台（#/review、#/dag、#/accept）和工单页分页共用这一份
import { useState } from 'react';
import { TaskDagView } from '../components/TaskDagView';
import { api, type TicketDetail } from '../lib/api';
import { useData } from '../lib/data';
import { tr } from '../lib/i18n';
import { Icon } from '../lib/Icon';
import type { StageId } from '../lib/route';
import { go, useUi } from '../lib/ui';
import { ReviewTab } from './TicketReview';
import { AcceptTab, TasksTab } from './TicketTasks';

interface Props {
  stage: StageId;
  d: TicketDetail;
  reload: () => Promise<void>;
  onBind?: () => void;
  /** 子任务阶段先显示拓扑图还是列表。 */
  tasksMode?: 'dag' | 'list';
}

export function StageBody({ stage, d, reload, onBind, tasksMode }: Props) {
  if (stage === 'review') return <ReviewTab d={d} reload={reload} onBind={onBind} />;
  if (stage === 'accept') return <AcceptTab d={d} reload={reload} />;
  return <TasksStage d={d} reload={reload} initial={tasksMode ?? 'list'} />;
}

function TasksStage({ d, reload, initial }: { d: TicketDetail; reload: () => Promise<void>; initial: 'dag' | 'list' }) {
  const [mode, setMode] = useState(initial);
  const ui = useUi();
  const { reload: reloadAll } = useData();
  const reloadBoth = async () => {
    await Promise.all([reload(), reloadAll()]);
  };
  const startAll = async () => {
    const ok = await ui.attempt(api.developmentStart(d.ticket.id), tr('已按依赖启动可执行子任务'));
    if (ok !== undefined) {
      await reloadBoth();
      go('#/runs');
    }
  };
  return (
    <>
      <div className="stage-tools">
        <div className="seg">
          <button className={mode === 'dag' ? 'on' : ''} onClick={() => setMode('dag')}>
            <Icon name="dag" size={12} />
            {tr('拓扑图')}
          </button>
          <button className={mode === 'list' ? 'on' : ''} onClick={() => setMode('list')}>
            <Icon name="list" size={12} />
            {tr('任务列表')}
          </button>
        </div>
      </div>
      {mode === 'dag' ? (
        <TaskDagView d={d} reload={reloadBoth} onOpenAdd={() => setMode('list')} onStartAll={() => void startAll()} />
      ) : (
        <TasksTab d={d} reload={reload} />
      )}
    </>
  );
}
