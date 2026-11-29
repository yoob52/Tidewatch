import { useId, useState } from 'react';
import { api, type DevelopmentTaskPlan, type Provider, type RunOverrides, type TicketRunConfig, type TicketRunOptions } from './api';
import { useData } from './data';
import { tr } from './i18n';
import { AGENTS, AgentTag, Field, Modal, useUi } from './ui';

/** 这个 Agent 能单独选的思考程度；空数组 = 不支持。 */
export function effortLevels(agent: string): string[] {
  return agent === 'codex' ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : agent === 'claude_code' ? ['low', 'medium', 'high'] : [];
}

/** Provider 的协议能不能给这个 Agent 用（和后端 `Protocol::supports` 一致）。 */
export function providerFits(p: Provider, agent: string): boolean {
  const k = p.protocol;
  if (agent === 'mock' || k === 'native') return true;
  if (agent === 'claude_code') return k === 'anthropic';
  if (agent === 'codex') return k === 'openai_responses' || k === 'openai_chat';
  if (agent === 'opencode' || agent === 'aider') return k !== 'gemini';
  if (agent === 'gemini') return k === 'gemini';
  return false;
}

/** 这次选的（或默认的）Provider 给不了这次的 Agent：不能开始。 */
export function runPickMisfit(config: TicketRunConfig, providers: Provider[], value: TicketRunOptions): boolean {
  const provider = providers.find((p) => p.id === (value.provider_id ?? config.provider_id));
  return !!provider && !providerFits(provider, value.agent ?? config.agent);
}

export function RunOptionsFields({ config, providers, value, onChange, pickAgent }: {
  config: TicketRunConfig;
  providers: Provider[];
  value: TicketRunOptions;
  onChange: (options: TicketRunOptions) => void;
  /** 工单级运行（预审 / 拆分 / 影响分析）可以这次换一个 Agent / Provider。 */
  pickAgent?: boolean;
}) {
  const id = useId();
  const agent = value.agent ?? config.agent;
  const provider = providers.find((p) => p.id === (value.provider_id ?? config.provider_id));
  const models = provider?.models ?? [];
  const effort = effortLevels(agent);
  const saved = config.reasoning_effort && effort.includes(config.reasoning_effort) ? config.reasoning_effort : null;
  const defaultModel = value.provider_id ? provider?.default_model : config.model;
  const runtime = (patch: RunOverrides) => onChange({ ...value, runtime: { ...value.runtime, ...patch } });
  const agentName = (a: string) => AGENTS[a]?.name ?? a;
  return (
    <div>
      {pickAgent ? (
        <>
        <div className="form-grid">
          <Field label="Agent">
            <select className="input" aria-label="Agent" value={value.agent ?? ''}
              onChange={(e) => onChange({ ...value, agent: e.target.value || undefined, provider_id: undefined, runtime: { ...value.runtime, reasoning_effort: undefined } })}>
              <option value="">{tr('跟随默认（{0}）', agentName(config.agent))}</option>
              {Object.entries(AGENTS).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}
            </select>
          </Field>
          <Field label="Provider">
            <select className="input" aria-label="Provider" value={value.provider_id ?? ''}
              onChange={(e) => onChange({ ...value, provider_id: e.target.value || undefined, runtime: { ...value.runtime, model: undefined } })}>
              <option value="">{tr('跟随默认（{0}）', providers.find((p) => p.id === config.provider_id)?.name ?? tr('本机登录态'))}</option>
              {providers.filter((p) => providerFits(p, agent)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
        </div>
        {provider && !providerFits(provider, agent) ? (
          <p className="dim" role="alert">{tr('这个 Provider 不支持 {0}，请换一个。', agentName(agent))}</p>
        ) : (
          <p className="dim">{tr('只用于这次运行，不改工单的默认设置。')}</p>
        )}
        </>
      ) : (
        <div className="row" style={{ margin: '10px 0' }}><AgentTag agent={config.agent} /></div>
      )}
      <Field label={tr('模型')}>
        <input className="input mono" aria-label={tr('模型')} list={models.length ? id : undefined}
          value={value.runtime?.model ?? ''} placeholder={defaultModel ?? tr('默认模型')}
          onChange={(e) => runtime({ model: e.target.value })} />
        {models.length > 0 && <datalist id={id}>{models.map((model) => <option key={model} value={model} />)}</datalist>}
      </Field>
      <Field label={tr('思考程度')}>
        <select className="input" aria-label={tr('思考程度')} disabled={!effort.length}
          value={value.runtime?.reasoning_effort ?? ''} onChange={(e) => runtime({ reasoning_effort: e.target.value })}>
          <option value="">{!effort.length ? tr('此 Agent 不支持单独设置思考程度') : saved ? tr('跟随子任务设置（{0}）', saved) : tr('跟随默认')}</option>
          {effort.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </Field>
      {config.reusable_run && (
        <Field label={tr('会话')}>
          <select className="input" aria-label={tr('会话')} value={value.resume_run_id ?? ''}
            onChange={(e) => onChange({ ...value, resume_run_id: e.target.value || undefined })}>
            <option value="">{tr('新建会话')}</option>
            <option value={config.reusable_run.id}>{tr('复用第 {0} 次工单运行的会话', config.reusable_run.number)}</option>
          </select>
          {value.resume_run_id && <p className="dim">{tr('将整理并沿用之前会话中仍有效的背景和决定，以当前 PRD 和验收标准为准。')}</p>}
        </Field>
      )}
    </div>
  );
}

function RunOptionsDialog({ config, providers, title, pickAgent, finish }: {
  config: TicketRunConfig;
  providers: Provider[];
  title: string;
  pickAgent?: boolean;
  finish: (options: TicketRunOptions | null) => void;
}) {
  const [options, setOptions] = useState<TicketRunOptions>({});
  return (
    <Modal title={title} width={480} onClose={() => finish(null)} footer={
      <>
        <button className="btn" onClick={() => finish(null)}>{tr('取消')}</button>
        <button className="btn primary" disabled={runPickMisfit(config, providers, options)} onClick={() => finish(options)}>{tr('确定')}</button>
      </>
    }>
      <RunOptionsFields config={config} providers={providers} value={options} onChange={setOptions} pickAgent={pickAgent} />
    </Modal>
  );
}

export function useChooseRun() {
  const ui = useUi();
  const { providers } = useData();
  return (config: TicketRunConfig, title: string, pickAgent = false) =>
    ui.choose<TicketRunOptions>((finish) => (
      <RunOptionsDialog config={config} providers={providers} title={title} pickAgent={pickAgent} finish={finish} />
    ));
}

export function useChooseTicketRun() {
  const ui = useUi();
  const choose = useChooseRun();
  return async (id: string, purpose: 'review' | 'split' | 'impact', title: string) => {
    const config = await ui.attempt(api.ticketRunConfig(id, purpose));
    return config ? choose(config, title, true) : null;
  };
}

function DevelopmentDialog({ tasks, providers, finish }: {
  tasks: DevelopmentTaskPlan[];
  providers: Provider[];
  finish: (value: Record<string, RunOverrides> | null) => void;
}) {
  const [runtime, setRuntime] = useState<Record<string, RunOverrides>>({});
  return (
    <Modal title={tr('开始开发')} hint={tr('以下设置仅用于本次入队的子任务，等待依赖的子任务仍使用各自的默认设置。')}
      onClose={() => finish(null)} footer={
        <>
          <button className="btn" onClick={() => finish(null)}>{tr('取消')}</button>
          <button className="btn primary" onClick={() => finish(runtime)}>{tr('开始开发')}</button>
        </>
      }>
      {tasks.map(({ id, title, config }) => (
        <fieldset key={id}>
          <legend>{title}</legend>
          <RunOptionsFields config={config} providers={providers} value={{ runtime: runtime[id] }}
            onChange={(options) => setRuntime((prev) => ({ ...prev, [id]: options.runtime ?? {} }))} />
        </fieldset>
      ))}
    </Modal>
  );
}

export function useChooseDevelopment() {
  const ui = useUi();
  const { providers } = useData();
  return async (id: string) => {
    const tasks = await ui.attempt(api.developmentPlan(id));
    if (!tasks) return null;
    if (!tasks.length) return {};
    return ui.choose<Record<string, RunOverrides>>((finish) => <DevelopmentDialog tasks={tasks} providers={providers} finish={finish} />);
  };
}
