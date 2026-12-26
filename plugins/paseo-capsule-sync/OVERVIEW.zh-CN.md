跨机断点同步（Capsule Sync）会持续捕获 Paseo 对话与 Git 工作区状态的客户端加密快照，让你随时合上笔记本、换到另一台电脑无缝接着工作，无需任何常驻电脑或中转服务器。

## 工作原理

在会话活跃期间，插件监听 Paseo 生命周期钩子（`agent.turn.before`、长回复期间定时增量检查点、`agent.turn.after`、`agent.close.after`）与防抖文件变更，全程确定性提取数据，不产生额外 LLM 调用。

对于 Git 仓库，插件使用独立的临时 `GIT_INDEX_FILE` 与影子裸对象库，将未推送的本地提交、暂存区改动、工作区改动以及允许的未追踪文件打包成薄 `git bundle`。该过程绝不修改源仓库的 `.git/index`、`HEAD`、分支或工作文件，也绝不向项目远程仓库推送 WIP 状态。

上传前，插件会排除命中路径黑名单的文件（`.env*`、`*.pem`、`*.key`、`id_*`、`*.p12`、`*secret*`、`*token*`、`*credential*`、`.git/`、`node_modules/` 及超过体积上限的文件），并对对话文本与差异执行正则与香农熵脱敏。数据在本地仅用 `age` 公钥加密后，作为不可变对象上传至 Cloudflare R2（或指定的本地目录），最后发布带 Ed25519 签名的版本记录与条件更新的主机清单（`If-Match` / `If-None-Match`）。

在另一台电脑上，插件后台定期拉取对端清单，校验签名与版本祖先关系并检测分叉。对于干净领先的对端会话，可在开机后自动在全新隔离的 Git Worktree 中预恢复代码并创建待命空闲 Agent，或发送原生通知引导你通过侧边栏 Continue 页面（或 `/resume` 命令）查看与恢复。自动预恢复不会自动触发 LLM 推理，也不会重放中断的命令。

## 配置前提

需要 macOS 或 Windows 11 上的 Paseo `>=0.22.4`、Git，以及 `age` 命令行工具（`age` 与 `age-keygen`，同时支持经典 X25519 与 `age` v1.3+ 后量子混合密钥）。

1. 创建私有的 Cloudflare R2 存储桶（或选用本地目录后端），并为 `<prefix>/blobs/` 下的加密对象配置生命周期自动过期规则。
2. 在每台主机本地运行内置配置脚本（`node scripts/setup-secrets.mjs`）写入凭证。所有秘密仅保存在 Windows DPAPI（`~/.paseo/paseo-capsule-sync.secrets.dpapi`）或 macOS Keychain 中，绝不写入 Paseo 主机设置 JSON，也不通过插件 RPC 传输。完整配置步骤见 [README.md](https://github.com/olsonwangyj/paseo-multi-agent/blob/main/plugins/paseo-capsule-sync/README.md)。
3. 在每台主机的 **Settings -> Plugins -> Capsule Sync** 中填写非敏感配置：主机标识（`mac` 或 `rog`）、存储后端、R2 Endpoint 与存储桶名、共享 `age` 公钥以及受信任的对端 Ed25519 签名公钥。
4. 点击 **Diagnostics -> Run checks** 一键验证 Git、`age`、系统凭证库、设置与存储连通性。

## 数据流向、权限与限制

- **数据去向**：加密后的对话胶囊与 Git 增量包通过 HTTPS（AWS SigV4）直接上传至你配置的 Cloudflare R2 存储桶，或写入本地目录。恢复会话并在你发送下一条消息时，受控的延续上下文会传递给所选的本地 Agent 提供方。
- **本地文件与权限**：服务端插件以守护进程用户权限运行，用于读取 Paseo 会话时间线、执行只读 Git 检查、在恢复时创建新 Git Worktree、调用本地 `age` 工具、读写 Windows DPAPI 或 macOS Keychain 凭证，并在本地持久化离线重试队列（`~/.paseo/capsule-sync-queue.json`）与自动恢复防重状态（`~/.paseo/capsule-sync-auto-resume-<host>.json`）。插件不会自动下载或安装任何外部软件。
- **主要设置**：可配置自动捕获开关、代码快照与未追踪文件开关、开机自动预恢复、对端通知、活跃捕获间隔、对端轮询间隔、每日 PUT 预算上限与单包体积上限。
- **已知限制**：不迁移正在运行的底层模型进程、终端进程或待处理权限弹窗。合盖瞬间或离线状态下尚未完成上传的最后数秒改动仍只留在源设备。本地 `.env` 密钥、被忽略的敏感文件与平台专属构建产物保留在各自本机。
