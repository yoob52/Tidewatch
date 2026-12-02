# 安全与本地存储

## 1. 目录布局

```
<数据目录>（Windows 默认在 %APPDATA% 下；开发 / 测试可用环境变量 TIDEWATCH_DATA_DIR 指定）
  tidewatch.db                    # SQLite（WAL），设置也存在库里
  logs\<run-id>.jsonl             # 原始运行日志，按保留天数清理
  backups\                        # 每日备份
  workspace\                      # 默认工作区（可在设置里改）
<工作区>
  repos\<project>\                # 由 git URL clone 的项目
  worktrees\<project>\<key>-<kind>\
  attachments\<ticket-key>\
```

工作区建议放在短路径、非系统盘，避免 Windows 长路径问题和杀毒软件频繁扫描（可提示用户把工作区加入 Defender 排除项）。

## 2. 密钥

- API Key 存储在 **Windows 凭据管理器**，数据库只存条目名 `secret_ref`。
- 注入时仅放入子进程环境变量；日志、命令记录、Prompt 预览中一律脱敏（`sk-****abcd`）。
- 导出 / 备份默认不包含密钥。

## 3. Agent 权限边界

- 子任务的 Agent 只在 worktree 中运行；出厂默认档位是 `workspace_write`。
- `full_auto` 可以在子任务上单独选，也可以在设置里设为所有 Agent 的默认；每次开始都要二次确认，系统不会自动让它入队，经接口开始只有 owner 能做并且要带 `confirm_full_auto`。
- AI 预审、拆分、影响分析在项目目录里跑：默认档位是 `full_auto` 时跟着它（发起前同样确认），否则只读。
- 运行环境变量白名单：只传必要的系统变量 + Provider 变量，避免把用户 shell 中的其他密钥泄露给 Agent。
- 观澜从不自动 `git push`；推送和开 PR 由用户点击触发。
- 危险命令高亮与（可选）拦截：基于 Agent 的工具调用事件识别；`guard.rs` 先按 shell 语法切分（引号、管道、`&&` / `;`）再匹配，避免把字符串里的文字误判成命令。
- 流程模板里的命令环节在项目目录里执行配置好的命令，有超时；只有能编辑设置的成员能改模板。

## 4. 数据安全

- 本地优先：除用户配置的 Provider 外，不向任何服务发送数据；无遥测（或默认关闭）。
- 每日自动备份数据库（保留 7 份），支持一键导出工单为 Markdown 归档。
- 外部同步凭据（飞书、GitHub Token）同样存于凭据管理器。
- 原始运行日志默认保留 30 天（设置 › 备份与导出，0 为永久），启动时和点「清理」时删除；运行记录和用量统计不受影响。见 [执行 §10](../03-agent/execution.md#10-日志保留与清理)。
- 本地 API 默认只监听 `127.0.0.1`。打开局域网访问时走明文 HTTP，令牌可能被同网段截获；需要跨机器访问时用 Caddy / Nginx 反代到 `127.0.0.1:端口` 并加 HTTPS，见 [本地 API](local-api.md)。
