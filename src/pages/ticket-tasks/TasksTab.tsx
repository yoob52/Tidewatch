import { tr } from '../../lib/i18n';
import { useState } from 'react';
import { api, type Task } from '../../lib/api';
import { useData } from '../../lib/data';
import { useConfirmTicketRun, useStartTask } from '../../lib/start';
import { useChooseDevelopment, useChooseTicketRun } from '../../lib/runOptions';
import { Icon } from '../../lib/Icon';
import { AgentTag, Empty, KindStamp, TASK_KIND, TaskStatusTag, fmtCost, fmtDur, runActive, runSeconds, useUi } from '../../lib/ui';
import type { TabProps } from '../Ticket';
import { TaskForm } from './TaskForm';
import { ProposalPanel } from './ProposalPanel';
import { CompareModal, ComparePanel, compareGroup } from './Compare';

export function TasksTab({ d, reload }: TabProps) {
  const { projects, providers } = useData();
  const ui = useUi();
  const confirmRun = useConfirmTicketRun();
  const chooseRun = useChooseTicketRun();
  const chooseDevelopment = useChooseDevelopment();
  const data = useData();
  const start = useStartTask(reload);
  const [adding, setAdding] = useState(false);
  const t = d.ticket;
  const refresh = () => Promise.all([reload(), data.reload()]);
  // 还没处理的建议：生成中、失败、等确认。只在定稿后、开始开发前有意义
  const proposal =
    t.status === 'finalized' ? ([d.impact, d.split].find((x) => x && ['running', 'pending', 'failed'].includes(x.status)) ?? null) : null;
  const canAdd = ['developing', 'finalized', 'acceptance'].includes(t.status) && proposal?.status !== 'running';
  const live = d.tasks.filter((k) => k.status !== 'cancelled');
  const waitingStart = live.filter((k) => ['pending', 'changes_requested'].includes(k.status));
  // full_auto 每次开始都要单独确认，"开始开发"不会带上它们
  const needConfirm = waitingStart.filter((k) => (k.permission_profile ?? data.settings.default_permission) === 'full_auto').length;
  const startable = waitingStart.length - needConfirm;

  const act = async (p: Promise<unknown>, ok: string) => {
    if ((await ui.attempt(p, ok)) !== undefined) await refresh();
  };
  const [comparing, setComparing] = useState<Task | null>(null);
  // 还在对比的各组，按原任务
  const groups = d.tasks.filter((k) => !k.compare_of).map((k) => compareGroup(d.tasks, k)).filter((g) => g.length > 1);
  const adopt = async (k: Task) => {
    const others = compareGroup(d.tasks, k).filter((x) => x.id !== k.id);
    if (
      await ui.confirm(
        tr('采用这个结果'),
        tr('其余 {0} 个候选会取消：worktree 删掉，分支留着。依赖它们的子任务改为依赖这一个。之后照常验收、合并。', others.length),
        tr('采用'),
      )
    )
      await act(api.taskAdopt(k.id), tr('已采用，其余候选已取消'));
  };

  return (
    <div className="page">
      <div className="tasks">
        {proposal && <ProposalPanel key={`${proposal.id}:${proposal.status}`} d={d} p={proposal} refresh={refresh} />}
        {groups.map((g) => (
          <ComparePanel key={g[0].id} group={g} runs={d.runs} adopt={(k) => void adopt(k)} />
        ))}
        {comparing && (
          <CompareModal
            task={comparing}
            onClose={() => setComparing(null)}
            onDone={() => {
              setComparing(null);
              void refresh();
            }}
          />
        )}
        {t.status === 'finalized' && !proposal && live.length > 0 && (
          <div className="callout tide">
            <Icon name="info" size={15} />
            <div className="grow">
              <b>{tr('PRD 已定稿，子任务已就绪。')}</b> {tr('开始开发后，')}{startable} {tr('个可以开始的子任务一起入队；等依赖的在依赖满足后自动开始。')}
              {needConfirm > 0 && tr(' 另有 {0} 个 full_auto 子任务不会自动开始，需要逐个点「开始」确认。', needConfirm)}
            </div>
            <button
              className="btn primary sm"
              onClick={async () => {
                const options = await chooseDevelopment(t.id);
                if (!options) return;
                const runs = await ui.attempt(api.developmentStart(t.id, options));
                if (runs) {
                  const confirmHint = needConfirm ? tr('；{0} 个 full_auto 子任务需要逐个点「开始」确认', needConfirm) : '';
                  ui.toast(
                    runs.length
                      ? tr('已入队 {0} 个子任务{1}', runs.length, confirmHint)
                      : needConfirm
                        ? tr('没有自动入队的子任务{0}', confirmHint)
                        : tr('没有可以马上开始的子任务'),
                  );
                  await refresh();
                }
              }}
            >
              <Icon name="play" size={13} />
              {tr('开始开发')}
            </button>
          </div>
        )}
        {d.tasks.length === 0 && !adding && !proposal && (
          <div className="card">
            <Empty
              icon="branch"
              title={tr('还没有子任务')}
              body={canAdd ? tr('每个子任务在自己的分支和 worktree 里交给一个 Agent 执行。') : tr('工单定稿（Bug 是开始修复）后才能创建子任务。')}
            >
              {t.status === 'finalized' && (
                <button
                  className="btn"
                  onClick={async () => {
                    const options = await chooseRun(t.id, 'split', tr('让 AI 拆分'));
                    if (options && (await confirmRun()) && (await ui.attempt(api.proposalRegenerate(t.id, options), tr('AI 正在拆分子任务')))) await refresh();
                  }}
                >
                  <Icon name="spark" size={13} />
                  {tr('让 AI 拆分')}
                </button>
              )}
            </Empty>
          </div>
        )}
        {d.tasks.map((k) => {
          const runs = d.runs.filter((r) => r.task_id === k.id);
          const last = runs[runs.length - 1];
          const activeRun = runs.find((r) => runActive(r.status) || r.status === 'queued');
          const cost = runs.reduce((a, r) => a + (r.cost_usd ?? 0), 0);
          const secs = runs.reduce((a, r) => a + runSeconds(r), 0);
          const docDeps = k.api_doc_deps ?? [];
          const depNames = k.depends_on.map(
            (id) => `${d.tasks.find((x) => x.id === id)?.title ?? tr('已删除的子任务')}${docDeps.includes(id) ? tr('（出接口文档即可）') : ''}`,
          );
          const apiDoc = d.artifacts.find((a) => a.task_id === k.id && a.kind === 'api_doc');
          const provider = providers.find((p) => p.id === (k.provider_id ?? last?.provider_id));
          return (
            <div key={k.id}>
              {depNames.length > 0 && (
                <div className="dep-line">
                  <span>
                    <Icon name="link" size={12} />
                    {tr('依赖：')}{depNames.join(tr('、'))}
                  </span>
                </div>
              )}
              <section className="task card">
                <header>
                  <KindStamp kind={k.kind} lg />
                  <div className="grow">
                    <b>{k.title}</b>
                    <div className="dim">
                      {TASK_KIND[k.kind]?.name ?? k.kind}{tr('子任务 ·')} {projects.find((p) => p.id === k.project_id)?.name ?? tr('已删除的项目')}
                    </div>
                  </div>
                  {compareGroup(d.tasks, k).length > 1 && <span className="tag tide">{tr('对比中')}</span>}
                  <TaskStatusTag status={k.status} />
                </header>
                <div className="task-grid">
                  <div>
                    <label>Agent</label>
                    {k.agent || last ? <AgentTag agent={k.agent ?? last!.agent} /> : <span className="dim">{tr('跟随默认')}</span>}
                  </div>
                  <div>
                    <label>{tr('Provider · 模型')}</label>
                    {provider?.name ?? tr('跟随默认')} · <span className="mono">{k.model ?? last?.model ?? tr('默认模型')}</span>
                  </div>
                  <div>
                    <label>{tr('权限档位')}</label>
                    <span className="tag line">
                      <Icon name="shield" size={11} />
                      {k.permission_profile ?? last?.permission ?? tr('跟随默认')}
                    </span>
                  </div>
                  <div>
                    <label>{tr('分支')}</label>
                    <span className="mono">{k.branch ?? tr('开始后创建')}</span>
                  </div>
                  <div style={{ gridColumn: 'span 2' }}>
                    <label>worktree</label>
                    <span className="mono">{k.worktree_path ?? (k.status === 'merged' ? tr('合并后已清理') : tr('开始后创建'))}</span>
                  </div>
                  <div>
                    <label>{tr('最近运行')}</label>
                    {last ? (
                      <>
                        <a className="lnk mono" href={`#/runs/${last.id}`}>
                          {tr('第')} {last.number} {tr('次')}
                        </a>{' '}
                        {tr('· 共')} {runs.length} {tr('次')}
                      </>
                    ) : (
                      <span className="dim">{tr('尚未运行')}</span>
                    )}
                  </div>
                  <div>
                    <label>{tr('耗时 · 费用')}</label>
                    <span className="mono">{runs.length ? `${fmtDur(secs)} · ${fmtCost(cost)}` : '—'}</span>
                  </div>
                  {last && last.diff_stat.length > 0 && (
                    <div style={{ gridColumn: 'span 4' }}>
                      <label>{tr('改动')}</label>
                      <span className="mono dim">
                        {last.diff_stat.length} {tr('个文件 +')}{last.diff_stat.reduce((a, x) => a + x.added, 0)} −
                        {last.diff_stat.reduce((a, x) => a + x.removed, 0)}
                      </span>
                      {k.merged_commit && <span className="tag moss" style={{ marginLeft: 8 }}>{tr('已合并')} {k.merged_commit.slice(0, 8)}</span>}
                    </div>
                  )}
                  {apiDoc && (
                    <div style={{ gridColumn: 'span 4' }}>
                      <label>{tr('接口文档')}</label>
                      <span className="tag tide">
                        <Icon name="file" size={11} />
                        {tr('已产出')}
                      </span>{' '}
                      <span className="mono">{apiDoc.path}</span>
                      {apiDoc.commit_sha ? <span className="mono dim"> · {apiDoc.commit_sha.slice(0, 8)}</span> : <span className="dim"> {tr('· 还在写，运行结束后提交')}</span>}
                    </div>
                  )}
                  {last?.error && (
                    <div style={{ gridColumn: 'span 4', color: 'var(--cinnabar)' }}>
                      <label>{tr('上次运行的错误')}</label>
                      {last.error}
                    </div>
                  )}
                </div>
                <footer>
                  {activeRun && (
                    <>
                      <a className="btn sm" href={`#/runs/${activeRun.id}`}>
                        <Icon name="term" size={13} />
                        {tr('看实时日志')}
                      </a>
                      <button
                        className="btn danger sm"
                        onClick={() => void act(api.runStop(activeRun.id), activeRun.status === 'queued' ? tr('已移出队列') : tr('正在停止，可稍后恢复原会话'))}
                      >
                        <Icon name="stop" size={13} />
                        {activeRun.status === 'queued' ? tr('取消排队') : tr('停止')}
                      </button>
                    </>
                  )}
                  {k.status === 'pending' && (
                    <button className="btn primary sm" onClick={() => void start(k)}>
                      <Icon name="play" size={13} />
                      {tr('开始')}
                    </button>
                  )}
                  {k.status === 'pending' && runs.length === 0 && !k.compare_of && compareGroup(d.tasks, k).length === 1 && (
                    <button className="btn sm" onClick={() => setComparing(k)} title={tr('同一个子任务交给几个 Agent 各做一遍，比较后采用一个')}>
                      <Icon name="branch" size={13} />
                      {tr('多 Agent 对比…')}
                    </button>
                  )}
                  {k.status === 'blocked' && (
                    <button className="btn sm" disabled title={docDeps.length ? tr('等后端子任务写出接口文档') : tr('等待依赖的子任务跑完')}>
                      <Icon name="play" size={13} />
                      {docDeps.length ? tr('等接口文档') : tr('等待依赖')}
                    </button>
                  )}
                  {['stopped', 'failed'].includes(k.status) && (
                    <button className="btn sm" onClick={() => void start(k)}>
                      <Icon name="resume" size={13} />
                      {k.status === 'stopped' ? tr('恢复') : tr('重试')}
                    </button>
                  )}
                  {k.status === 'changes_requested' && (
                    <button className="btn primary sm" onClick={() => void start(k)}>
                      <Icon name="resume" size={13} />
                      {tr('按打回意见返工')}
                    </button>
                  )}
                  {k.status === 'review' && (
                    <a className="btn primary sm" href={`#/ticket/${t.key}/accept`}>
                      {tr('去验收')}
                    </a>
                  )}
                  {k.status === 'accepted' && (
                    <button className="btn primary sm" onClick={() => void act(api.taskMerge(k.id), tr('已合并，worktree 已清理'))}>
                      <Icon name="merge" size={13} />
                      {tr('合并到主分支')}
                    </button>
                  )}
                  {!['merged', 'cancelled', 'running', 'queued'].includes(k.status) && (
                    <button
                      className="btn ghost sm"
                      onClick={async () => {
                        if (await ui.confirm(tr('取消子任务'), tr('会删除它的 worktree；分支保留，改动不会丢。'), tr('取消子任务'), true))
                          await act(api.taskCancel(k.id), tr('已取消子任务'));
                      }}
                    >
                      {tr('取消子任务')}
                    </button>
                  )}
                </footer>
              </section>
            </div>
          );
        })}
        {adding ? (
          <TaskForm
            d={d}
            onDone={(created) => {
              setAdding(false);
              if (created) void refresh();
            }}
          />
        ) : (
          canAdd && (
            <div className="row" style={{ marginTop: 12 }}>
              <button className="btn" onClick={() => setAdding(true)}>
                <Icon name="plus" size={13} />
                {tr('添加子任务')}
              </button>
            </div>
          )
        )}
      </div>
    </div>
  );
}
