import { lang, tr, type Lang } from '../lib/i18n';
// 设置：工作区与并发、默认执行配置、自动化、Prompt 模板、通知与外观、本机环境
import { open } from '@tauri-apps/plugin-dialog';
import { useEffect, useState } from 'react';
import { api, type Detection, type Settings } from '../lib/api';
import { useData } from '../lib/data';

import { AGENTS, PERMISSIONS, Seg, Switch, switchLang, useUi } from '../lib/ui';
import { SyncSection } from './settings/SyncSection';
import { PromptTemplates } from './settings/PromptTemplates';
import { WorkflowSection } from './settings/WorkflowSection';
import { ApiSection } from './settings/ApiSection';
import { EnvironmentSection } from './settings/EnvironmentSection';
import { StorageSection } from './settings/StorageSection';

const SECTIONS = [tr('工作区与并发'), tr('默认执行配置'), tr('自动化'), tr('Prompt 模板'), tr('通知与外观'), tr('备份与导出'), tr('接口与成员'), tr('外部同步'), tr('工作流'), tr('本机环境')];

const SHELL_NAME: Record<Settings['agent_shell'], string> = {
  auto: tr('自动'),
  pwsh: 'PowerShell 7',
  powershell: 'Windows PowerShell',
  git_bash: 'Git Bash',
};

const SHELL_HINT: Record<Settings['agent_shell'], string> = {
  auto: tr('按 Agent 自己的默认（Codex 用 PowerShell，Claude Code 用 Git Bash）。使用 Microsoft Store 版 PowerShell 时，跳过别名并查找实际安装路径'),
  pwsh: tr('使用已安装的 PowerShell 7，支持 Microsoft Store 版。Claude Code 额外开启 PowerShell 工具'),
  powershell: tr('系统自带的 powershell.exe。Claude Code 额外开启 PowerShell 工具'),
  git_bash: tr('Claude Code 用 Git for Windows 的 bash。Codex 只能用 PowerShell，不受影响'),
};

const PERMISSION_HINT: Record<string, string> = {
  read_only: tr('只读，不改文件'),
  workspace_write: tr('可改 worktree 内的文件'),
  full_auto: tr('不经确认执行任意命令'),
};

export function SettingsPage({
  theme,
  setTheme,
  agents,
}: {
  theme: 'light' | 'dark';
  setTheme: (t: 'light' | 'dark') => void;
  agents: Detection[] | null;
}) {
  const { settings, providers, reload } = useData();
  const ui = useUi();
  const [workspace, setWorkspace] = useState(settings.workspace_dir ?? '');

  useEffect(() => setWorkspace(settings.workspace_dir ?? ''), [settings.workspace_dir]);

  const save = async (patch: Partial<Settings>) => {
    if ((await ui.attempt(api.settingsSave({ ...settings, ...patch }))) !== undefined) await reload();
  };

  const pickWorkspace = async () => {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir === 'string') await save({ workspace_dir: dir });
  };

  const stepper = (value: number, min: number, max: number, step: number, apply: (n: number) => void) => (
    <div className="stepper">
      <button disabled={value <= min} onClick={() => apply(Math.max(min, value - step))} aria-label={tr('减少')}>
        −
      </button>
      <b>{value}</b>
      <button disabled={value >= max} onClick={() => apply(Math.min(max, value + step))} aria-label={tr('增加')}>
        +
      </button>
    </div>
  );

  return (
    <div className="page flush split">
      <nav className="snav">
        {SECTIONS.map((s, i) => (
          <a key={s} href={`#/settings`} onClick={() => document.getElementById(`set-${i}`)?.scrollIntoView({ behavior: 'smooth' })}>
            {s}
          </a>
        ))}
      </nav>
      <section className="sbody">
        <h3 id="set-0">{SECTIONS[0]}</h3>
        <div className="card">
          <div className="srow">
            <div>
              <b>{tr('工作区目录')}</b>
              <p>{tr('子任务的 worktree 建在这里；留空则放在数据目录下。Windows 上建议用短路径。')}</p>
            </div>
            <div className="sctl">
              <input
                className="input mono"
                style={{ width: 300 }}
                value={workspace}
                onChange={(e) => setWorkspace(e.target.value)}
                onBlur={() => workspace !== (settings.workspace_dir ?? '') && void save({ workspace_dir: workspace || null })}
                placeholder={tr('默认：数据目录/workspace')}
                aria-label={tr('工作区目录')}
              />
              <button className="btn sm" onClick={() => void pickWorkspace()}>
                {tr('选择')}
              </button>
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('全局并发上限')}</b>
              <p>{tr('同时运行的 Agent 数；超出的进入队列，按工单优先级和入队时间出队。')}</p>
            </div>
            <div className="sctl">{stepper(settings.max_concurrency, 1, 8, 1, (n) => void save({ max_concurrency: n }))}</div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('单次运行超时')}</b>
              <p>{tr('超过这个时长，观澜会停止 Agent 并把运行记为失败。单位：分钟。')}</p>
            </div>
            <div className="sctl">{stepper(settings.run_timeout_minutes, 10, 480, 10, (n) => void save({ run_timeout_minutes: n }))}</div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('单次运行花费上限')}</b>
              <p>{tr('这一轮的花费（Agent 上报，或按 Provider 单价估算）超过它就停止并记为失败。单位：美元，0 表示不限。Claude Code 运行中途按 Provider 单价估算（没填单价就只能在结束时判定）；Codex 只在一轮结束时上报用量，超限只能事后记为失败。')}</p>
            </div>
            <div className="sctl">{stepper(settings.budget_usd_per_run, 0, 100, 1, (n) => void save({ budget_usd_per_run: n }))}</div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('单次运行 Token 上限')}</b>
              <p>{tr('输入加输出 Token 超过它就停止。单位：万 Token，0 表示不限。Claude Code 每次请求后累计一次；Codex 只在一轮结束时上报。')}</p>
            </div>
            <div className="sctl">{stepper(Math.round(settings.budget_tokens_per_run / 10000), 0, 5000, 50, (n) => void save({ budget_tokens_per_run: n * 10000 }))}</div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('卡住检测')}</b>
              <p>{tr('Agent 连续这么多分钟没有任何输出就提醒你，或直接停止这一轮。单位：分钟，0 表示不检测。')}</p>
            </div>
            <div className="sctl" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {stepper(settings.stuck_minutes, 0, 120, 5, (n) => void save({ stuck_minutes: n }))}
              <select className="input" style={{ width: 110 }} value={settings.stuck_action} onChange={(e) => void save({ stuck_action: e.target.value as 'notify' | 'stop' })} aria-label={tr('卡住时')}>
                <option value="notify">{tr('只提醒')}</option>
                <option value="stop">{tr('停止运行')}</option>
              </select>
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('发现危险命令就停止')}</b>
              <p>{tr('rm -r、git push、git reset --hard、sudo 等命令在运行日志里总会标红并提醒；打开后还会停掉这一轮。只能在 Agent 报出命令之后停，已经开始执行的那一条拦不住。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.stop_on_danger} onChange={(v) => void save({ stop_on_danger: v })} label={tr('发现危险命令就停止')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('开发时也发送已被取代的图')}</b>
              <p>{tr('PRD 里被你替换掉的原图默认只在预审时发给 Agent；开发阶段不发，免得它照着旧图做。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.send_superseded_images} onChange={(v) => void save({ send_superseded_images: v })} label={tr('开发时也发送已被取代的图')} />
            </div>
          </div>
        </div>

        <h3 id="set-1">{SECTIONS[1]}</h3>
        <div className="card">
          <div className="srow">
            <div>
              <b>{tr('默认 Agent')}</b>
              <p>{tr('优先级：子任务 → 工单 → 项目 → 这里。')}</p>
            </div>
            <div className="sctl">
              <select className="input" style={{ width: 220 }} value={settings.default_agent} onChange={(e) => void save({ default_agent: e.target.value })}>
                {Object.entries(AGENTS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('默认 Provider')}</b>
              <p>{tr('不选则用 Agent 在本机登录的账号。')}</p>
            </div>
            <div className="sctl">
              <select
                className="input"
                style={{ width: 220 }}
                value={settings.default_provider_id ?? ''}
                onChange={(e) => void save({ default_provider_id: e.target.value || null })}
              >
                <option value="">{tr('本机登录态')}</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('默认权限档位')}</b>
              <p>
                {PERMISSION_HINT[settings.default_permission]}
                {tr('。对所有 Agent 生效，子任务上可以单独改。选 full_auto 时，每次开始都要确认；AI 预审、拆分和影响分析也以 full_auto 运行，其他档位下它们只读。')}
              </p>
            </div>
            <div className="sctl">
              <Seg
                value={settings.default_permission}
                onChange={async (v) => {
                  if (
                    v === 'full_auto' &&
                    !(await ui.confirm(tr('把 full_auto 设为默认'), tr('Codex 用 danger-full-access，Claude Code 用 bypassPermissions，Gemini 用 yolo：Agent 不经确认执行任意命令。每次开始仍会再确认一次。'), tr('设为默认'), true))
                  )
                    return;
                  void save({ default_permission: v });
                }}
                options={PERMISSIONS.map((p) => [p, p] as const)}
              />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('Agent 使用的 Shell（Windows）')}</b>
              <p>{SHELL_HINT[settings.agent_shell]}</p>
            </div>
            <div className="sctl">
              <select
                className="input"
                style={{ width: 220 }}
                value={settings.agent_shell}
                onChange={(e) => void save({ agent_shell: e.target.value as Settings['agent_shell'] })}
              >
                {Object.entries(SHELL_NAME).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <h3 id="set-2">{SECTIONS[2]}</h3>
        <div className="card">
          <div className="srow">
            <div>
              <b>{tr('确认拆分后立刻开始开发')}</b>
              <p>{tr('确认拆分建议或变更影响分析后，能开始的子任务直接入队。关闭时要自己点「开始开发」。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.auto_develop} onChange={(v) => void save({ auto_develop: v })} label={tr('确认拆分后立刻开始开发')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('依赖满足后自动开始')}</b>
              <p>{tr('后端写出接口文档、或依赖的子任务跑完后，等它的子任务自动入队。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.auto_start_unblocked} onChange={(v) => void save({ auto_start_unblocked: v })} label={tr('依赖满足后自动开始')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('运行结束后自动检查')}</b>
              <p>{tr('依次执行项目配置的 Lint、类型检查、测试和构建命令，结果显示在验收页。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.auto_test} onChange={(v) => void save({ auto_test: v })} label={tr('运行结束后自动检查')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('检查失败自动修复')}</b>
              <p>{tr('自动检查没过时，把失败的命令和输出交回给同一个 Agent 接着修，最多修这么多次；还不过再交给你验收。0 表示不自动修。')}</p>
            </div>
            <div className="sctl">{stepper(settings.auto_fix_attempts, 0, 5, 1, (n) => void save({ auto_fix_attempts: n }))}</div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('自动 AI 交叉审查')}</b>
              <p>{tr('子任务进入待验收时，自动让另一个 Agent 只读审查 Diff，问题列表显示在验收页供你参考。会多花一轮费用；关掉时可以在验收页手动发起。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.auto_cross_review} onChange={(v) => void save({ auto_cross_review: v })} label={tr('自动 AI 交叉审查')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('合并方式')}</b>
              <p>{tr('merge 保留子任务分支上的每个提交；squash 压成一个提交。观澜不会自动推送到远程。')}</p>
            </div>
            <div className="sctl">
              <Seg
                value={settings.merge_mode}
                onChange={(v) => void save({ merge_mode: v })}
                options={[
                  ['merge', 'merge'],
                  ['squash', 'squash'],
                ]}
              />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('合并后删除子任务分支')}</b>
              <p>{tr('worktree 总会清理。关闭后分支保留，需要时自己删除。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.delete_branch_after_merge} onChange={(v) => void save({ delete_branch_after_merge: v })} label={tr('合并后删除子任务分支')} />
            </div>
          </div>
        </div>

        <h3 id="set-3">{SECTIONS[3]}</h3>
        <PromptTemplates />

        <h3 id="set-4">{SECTIONS[4]}</h3>
        <div className="card">
          <div className="srow">
            <div>
              <b>{tr('系统通知')}</b>
              <p>{tr('运行完成、失败或被中断时弹出桌面通知。')}</p>
            </div>
            <div className="sctl">
              <Switch on={settings.notifications} onChange={(v) => void save({ notifications: v })} label={tr('系统通知')} />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('关闭窗口时')}</b>
              <p>{tr('缩到系统托盘时，正在跑的 Agent 会继续运行；在托盘图标上右键可以退出观澜。')}</p>
            </div>
            <div className="sctl">
              <Seg
                value={settings.close_to_tray ? 'tray' : 'quit'}
                onChange={(v) => void save({ close_to_tray: v === 'tray' })}
                options={[
                  ['tray', tr('缩到系统托盘')],
                  ['quit', tr('退出观澜')],
                ]}
              />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('外观')}</b>
              <p>{tr('只保存在这台机器上。')}</p>
            </div>
            <div className="sctl">
              <Seg
                value={theme}
                onChange={setTheme}
                options={[
                  ['light', tr('浅色')],
                  ['dark', tr('深色')],
                ]}
              />
            </div>
          </div>
          <div className="srow">
            <div>
              <b>{tr('语言')}</b>
              <p>{tr('界面语言；切换后页面会重新加载。Agent 的提示词和运行日志不受影响。')}</p>
            </div>
            <div className="sctl">
              <Seg<Lang>
                value={lang}
                onChange={(v) => void switchLang(ui, v)}
                options={[
                  ['zh', '中文'],
                  ['en', 'English'],
                ]}
              />
            </div>
          </div>
        </div>

        <h3 id="set-5">{SECTIONS[5]}</h3>
        <StorageSection settings={settings} save={save} />

        <h3 id="set-6">{SECTIONS[6]}</h3>
        <ApiSection settings={settings} save={save} />

        <h3 id="set-7">{SECTIONS[7]}</h3>
        <SyncSection />

        <h3 id="set-8">{SECTIONS[8]}</h3>
        <WorkflowSection />

        <h3 id="set-9">{SECTIONS[9]}</h3>
        <EnvironmentSection agents={agents} />
      </section>
    </div>
  );
}
