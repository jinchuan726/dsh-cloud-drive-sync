# 更新记录

## 0.5.0

改名：`dsh-wopan-sync` → `dsh-cloud-drive-sync`，包名、命名空间、仓库名统一。

兼容性说明：

- `package.json` 的 `name`、`client.js` 的 `id`、`cordis.patch.yml` 的 `name` 全部改为 `dsh-cloud-drive-sync`。
- loader entry 的 `id` 从 `wopan-sync` 改为 `cloud-drive-sync`。已安装旧版的需先卸载再装，否则设置页写配置会报 `Plugin entry … has no volatile fields`。
- HTTP 路由前缀从 `/wopan-sync/api/*` 改为 `/cloud-drive-sync/api/*`。
- 数据目录从 `<DSH_HOME>/wopan-sync/` 改为 `<DSH_HOME>/cloud-drive-sync/`。旧目录会回退读取一次，登录状态不受影响。
- 工具名（`wopan_sync`、`wopan_backup` 等 14 个）保持不变，环境变量 `WOPAN_HOME` / `WOPAN_TOKENS_PATH` 同样保留，已有脚本不用改。

## 0.4.0

新增记忆层双向同步，人设、会话记录与记忆库可在多台设备之间保持一致。

新增内容：

- `wopan_sync` 工具：双向同步人设、会话记录与记忆库。
- `wopan_sync_status` 工具：查看上次同步结果与本地墓碑数。
- `lib/sync.mjs`：同步引擎，采用三方合并（local / remote / base），base 由远端 `manifest.json` 的文件 hash 与本地影子副本共同确定。
- `lib/merge.mjs`：零依赖三方按行合并。同位置双方各自插入的行都保留；同一行改成不同值记为冲突，本地落 `.conflict-ours` / `.conflict-theirs` 待人工裁决。
- `lib/tombstone.mjs`：删除墓碑账本，删除动作跨设备传播，默认 30 天有效（`tombstoneDays` 可配）。
- 远端 `<rootDir>/sync/` 下的镜像树与 `manifest.json`，与备份快照目录互不干扰。
- 面板新增「双向同步」卡片：立即同步、上传统计、冲突明细。
- 设置项 `autoSync`、`tombstoneDays`。

同步语义：

- 首次同步以本地现状建立基线。
- `local==base` 下载云端，`remote==base` 上传本地，两边一致只更新 base。
- 三方全不同时，可读文本走按行合并，其余文件按「本地 24 小时内改过则本地胜，否则云端胜」。
- 删除传播双向生效，两端都完成后清除墓碑。

## 0.3.0

首个完整版本，重写为跨平台 Node 实现。

- 备份引擎改为纯 Node（`lib/backup.mjs`），由插件自身调度，不再依赖 bash 与 systemd timer。
- 新增 `lib/paths.mjs`，作为所有路径的唯一来源，支持 `DSH_HOME` / `WOPAN_HOME` / `WOPAN_TOKENS_PATH` 覆盖。
- 新增 `lib/hostdeps.mjs`，从宿主树动态解析 `@deepseek-ai/schemastery` 与 `dsh-tools`，取不到时退回本地等价实现。
- 新增 `wopan_backup_plan` 工具，预览本次备份内容而不上传。
- 新增 `lib/selfcheck.mjs` 与 `lib/doctor.mjs`，分别用于发布前自检和运行时诊断。
- 设置页改为账号 / 备份 / 设置三块，样式统一走主题变量。
- 移除 `backupScript` 配置项，改由设置页控制每日自动备份、时间、会话范围、云端保留与云端根目录。
- 修复 `files` 中列出了不存在的 `LICENSE`。
- 补 `engines.dsh` 与两个 optional `peerDependencies`。
- `tokens.json` 原子写改为 Windows 兼容（rename 失败先删再 rename），`chmod 600` 加异常保护。
- 面板不再写死白底与强调色，暗色主题下正常显示。
