// 设置：本机环境（版本、数据库、Git、已检测到的 Agent）和 Agent 能力矩阵
import { useEffect, useState } from 'react';
import { api, type Detection, type SystemInfo } from '../../lib/api';
import { tr } from '../../lib/i18n';
import { Icon } from '../../lib/Icon';
import { AGENTS } from '../../lib/ui';
import { AgentMatrix } from './AgentMatrix';

export function EnvironmentSection({ agents }: { agents: Detection[] | null }) {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  useEffect(() => {
    api.systemInfo().then(setInfo, () => undefined);
  }, []);
  return (
    <>
      <div className="card">
        <div className="srow">
          <div>
            <b>{tr('观澜')}</b>
            <p>{info ? `${info.version} · ${info.os}` : tr('读取中…')}</p>
          </div>
        </div>
        <div className="srow">
          <div>
            <b>{tr('数据库')}</b>
            <p className="mono">{info?.db_path ?? '—'}</p>
            {info && (
              <p>
                {tr('结构第')} {info.schema_version} {tr('版 · SQLite')} {info.sqlite_version}
              </p>
            )}
          </div>
        </div>
        <div className="srow">
          <div>
            <b>{tr('密钥存放')}</b>
            <p>{info?.secret_store ?? '—'}</p>
          </div>
        </div>
        <div className="srow">
          <div>
            <b>Git</b>
            <p>{info ? (info.git_version ?? tr('未安装：worktree 隔离需要 git')) : '—'}</p>
            {info?.long_paths_hint && <p>{info.long_paths_hint}</p>}
          </div>
        </div>
        {(agents ?? []).map((a) => (
          <div className="srow" key={a.kind}>
            <div>
              <b>{AGENTS[a.kind]?.name ?? a.kind}</b>
              <p className="mono">
                {a.installed ? (a.path ?? tr('内置')) : AGENTS[a.kind]?.install ? tr('未检测到命令行版，安装：{0}', AGENTS[a.kind].install) : tr('未检测到')}
              </p>
            </div>
            <div className="sctl">
              <span className={`tag ${a.installed ? 'moss' : 'amber'}`}>
                <Icon name={a.installed ? 'check' : 'alert'} size={11} />
                {a.installed ? (a.version ?? tr('已安装')) : tr('未安装')}
              </span>
            </div>
          </div>
        ))}
        {agents === null && (
          <div className="srow">
            <div>
              <b>Agent</b>
              <p>{tr('检测中…')}</p>
            </div>
          </div>
        )}
      </div>
      <AgentMatrix agents={agents} />
    </>
  );
}
