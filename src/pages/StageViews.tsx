import { useState, type ReactNode } from 'react';
import { useActiveTicket } from '../lib/activeTicket';
import { api, type TicketDetail } from '../lib/api';
import { useData } from '../lib/data';
import { tr } from '../lib/i18n';
import { Icon } from '../lib/Icon';
import { Empty, STAGE_NAME, Tag, go, stageTone, useUi } from '../lib/ui';
import { TaskDagView } from '../components/TaskDagView';
import { ReviewTab } from './TicketReview';
import { ProjectBindings } from './Ticket';
import { AcceptTab, TasksTab } from './TicketTasks';

function ActiveTicketGuard({
  stageTitle,
  children,
}: {
  stageTitle: string;
  children: (d: TicketDetail, reload: () => Promise<void>) => ReactNode;
}) {
  const { activeTicket, detail, detailError, reloadDetail } = useActiveTicket();

  if (!activeTicket) {
    return (
      <div className="page">
        <div className="card">
          <Empty
            icon="list"
            title={tr('还没有选中的工单')}
            body={tr('在顶部工单选择器中挑选一个工单，或新建工单以进入「{0}」。', stageTitle)}
          >
            <a className="btn primary" href="#/new">
              <Icon name="plus" size={13} />
              {tr('新建工单')}
            </a>
            <a className="btn" href="#/overview">
              {tr('返回决策总览')}
            </a>
          </Empty>
        </div>
      </div>
    );
  }

  if (detailError) {
    return (
      <div className="page">
        <div className="card">
          <Empty icon="alert" title={tr('读取工单失败')} body={detailError}>
            <button className="btn" onClick={() => void reloadDetail()}>
              {tr('重试')}
            </button>
          </Empty>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="page">
        <div className="card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)' }}>
          {tr('正在加载 {0} …', activeTicket.key)}
        </div>
      </div>
    );
  }

  return <>{children(detail, reloadDetail)}</>;
}

function StageSubhead({
  d,
  badge,
  right,
}: {
  d: TicketDetail;
  badge: string;
  right?: ReactNode;
}) {
  const t = d.ticket;
  return (
    <div className="stage-subhead">
      <div className="row" style={{ gap: 8, minWidth: 0 }}>
        <span className="key">{t.key}</span>
        <b className="ell" style={{ fontSize: 13 }}>{t.title}</b>
        <Tag tone={stageTone(t.status)}>{STAGE_NAME[t.status]}</Tag>
        <span className="tag line">{badge}</span>
      </div>
      <div className="row" style={{ gap: 7, flexShrink: 0 }}>
        {right}
        <a className="btn ghost sm" href={`#/ticket/${t.key}`}>
          {tr('工单全貌')}
        </a>
      </div>
    </div>
  );
}

export function ReviewStagePage() {
  const [binding, setBinding] = useState(false);

  return (
    <ActiveTicketGuard stageTitle={tr('需求预审')}>
      {(d, reload) => {
        const ver = d.versions[d.versions.length - 1]?.version ?? 1;
        const pendingIssues = d.issues.filter((i) => i.resolution === 'open' || i.resolution === 'pending_confirm').length;
        const canBind = !d.ticket.finalized_version_id && ['draft', 'human_review'].includes(d.ticket.status);
        return (
          <div className="stage-page">
            <StageSubhead
              d={d}
              badge={`PRD v${ver}${d.ticket.finalized_version_id ? tr(' · 已定稿') : ''}`}
              right={
                <>
                  {canBind && !d.ticket.projects.length && (
                    <button className="btn sm" onClick={() => setBinding(true)}>
                      {tr('绑定项目')}
                    </button>
                  )}
                  {pendingIssues > 0 && (
                    <span className="tag amber">{pendingIssues} {tr('条待拍板')}</span>
                  )}
                  <a className="btn sm" href="#/dag">
                    {tr('02 任务拆解 →')}
                  </a>
                </>
              }
            />
            <div className="stage-body">
              <ReviewTab d={d} reload={reload} onBind={canBind ? () => setBinding(true) : undefined} />
            </div>
            {binding && (
              <ProjectBindings key={d.ticket.id} d={d} reload={reload} onClose={() => setBinding(false)} />
            )}
          </div>
        );
      }}
    </ActiveTicketGuard>
  );
}

export function DagStagePage() {
  const [mode, setMode] = useState<'dag' | 'list'>('dag');
  const ui = useUi();
  const { reload: reloadAll } = useData();

  return (
    <ActiveTicketGuard stageTitle={tr('任务拆解')}>
      {(d, reload) => {
        const liveCount = d.tasks.filter((k) => k.status !== 'cancelled').length;
        const startAll = async () => {
          const ok = await ui.attempt(api.developmentStart(d.ticket.id), tr('已按依赖启动可执行子任务'));
          if (ok !== undefined) {
            await Promise.all([reload(), reloadAll()]);
            go('#/runs');
          }
        };
        return (
          <div className="stage-page">
            <StageSubhead
              d={d}
              badge={`${liveCount} ${tr('个子任务')}`}
              right={
                <>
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
                  <a className="btn sm" href="#/runs">
                    {tr('03 并发舞台 →')}
                  </a>
                </>
              }
            />
            <div className="stage-body">
              {mode === 'dag' ? (
                <TaskDagView
                  d={d}
                  reload={async () => {
                    await Promise.all([reload(), reloadAll()]);
                  }}
                  onOpenAdd={() => setMode('list')}
                  onStartAll={() => void startAll()}
                />
              ) : (
                <TasksTab d={d} reload={reload} />
              )}
            </div>
          </div>
        );
      }}
    </ActiveTicketGuard>
  );
}

export function AcceptStagePage() {
  const ui = useUi();
  const { reload: reloadAll } = useData();

  return (
    <ActiveTicketGuard stageTitle={tr('差异验收')}>
      {(d, reload) => {
        const viewable = d.tasks.filter((k) => ['review', 'accepted', 'merged'].includes(k.status));
        const requestChange = async () => {
          const reason = await ui.prompt(
            tr('发起需求变更'),
            tr('将工单退回到需求预审阶段并生成新版 PRD，已有改动会保留以便对比。'),
            tr('变更原因'),
            tr('发起变更'),
            true,
          );
          if (!reason) return;
          const res = await ui.attempt(api.changeRequest(d.ticket.id, reason, false), tr('已发起需求变更'));
          if (res) {
            await Promise.all([reload(), reloadAll()]);
            go('#/review');
          }
        };
        return (
          <div className="stage-page">
            <StageSubhead
              d={d}
              badge={tr('{0} 个可验收分支', viewable.length)}
              right={
                <>
                  {['finalized', 'developing'].includes(d.ticket.status) && (
                    <button className="btn sm" onClick={() => void requestChange()}>
                      <Icon name="undo" size={12} />
                      {tr('需求变更')}
                    </button>
                  )}
                  <a className="btn sm" href="#/runs">
                    {tr('← 并发舞台')}
                  </a>
                </>
              }
            />
            <div className="stage-body">
              <AcceptTab d={d} reload={reload} />
            </div>
          </div>
        );
      }}
    </ActiveTicketGuard>
  );
}
