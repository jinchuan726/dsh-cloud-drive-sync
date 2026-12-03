# dsh-cloud-drive-sync

把 DeepSeek Harness 的**人设文件、最近几天的会话记录和关键配置**备份到你自己的**联通云盘**，每天定时跑一次，也可以在设置页手动点一下。

面向 Windows 写的（Linux / macOS 同样能跑），纯 Node，零外部依赖。

---

## 双向同步

插件的核心是**记忆层双向同步**：人设、全部会话记录和记忆库，在多台设备之间保持一致。

- **范围**：人设文件 + `<DSH_HOME>/sessions/` 整目录 + `<DSH_HOME>/memory/`（存在才同步）。
- **远端**：`<rootDir>/sync/` 下按本地相对路径镜像（`sync/sessions/...`），另有一份 `manifest.json` 记录各文件的 hash（合并的 base）与云端墓碑。
- **合并**：可读文本（.md/.txt/.json/.jsonl/.yml/.csv/.log）冲突时自动按行三方合并：同位置两边各自插入的行都保留（会话记录语义），同一行改成不同值才落 `.conflict-ours` / `.conflict-theirs` 等人工裁决。
- **删除**：走墓碑。一台设备删了，30 天内（可配）另一台同步时会跟着删；两边都删干净后墓碑自动清除。
- **首次同步**：把本地现状上传建立基线。
- 每日定时同步与备份共用一个时间点（先同步、后备份快照）；也可以用面板的“立即同步”按钮或 `wopan_sync` 工具随时跑。

---

## 备份快照

除了双向同步，插件还提供**带时间戳的备份快照**（防灾用，两者互补）：

| 内容 | 来源 | 云端位置 |
|---|---|---|
| 人设文件 | `<DSH_HOME>/persona.md`（存在才传；文件名可用设置项 `personaFile` 或环境变量 `DSH_PERSONA_FILE` 改） | `<root>/memory/` |
| 最近 N 天的会话 | `<DSH_HOME>/sessions/` 下的 `session*.jsonl.zstd` | `<root>/sessions/<YYYY-MM-DD>/` |
| 关键配置 | `profiles/<p>/cordis.patch.yml`、`config.json`（存在才传） | `<root>/server-config/` |

`<root>` 默认 `dsh-backup`，可在设置页改。云端超过保留天数（默认 14 天）的快照会被自动清理。

> **不会**上传的东西：API Key、MCP 凭据、任何 `tokens.json`。令牌只写在本机 `<DSH_HOME>/cloud-drive-sync/tokens.json`，权限 600。

---

## 安装

```bash
# 从 GitHub 装（DSH 会读 cordis.patch.yml 自动挂载）
plugin_manager install_bundle <你的用户名>/dsh-cloud-drive-sync

# 或者本地目录
plugin_manager install_bundle /path/to/dsh-cloud-drive-sync
```

装完重启 DSH，设置页会出现 **联通云盘备份** 面板。

### 前置条件

- DSH ≥ 0.1.7
- Node ≥ 18（DSH 自带的运行时够用）

---

## 设置项

全部在设置页里改，写进 DSH 的设置表单，同时落一份到 `<DSH_HOME>/cloud-drive-sync/config.json`。

| 项 | 默认 | 说明 |
|---|---|---|
| 每日自动备份 | 开 | 关掉后只能手动触发 |
| 每天时间 | 04:00 | 本地时间；插件每分钟检查一次，到点跑 |
| 会话范围 | 7 天 | 只传这个天数内改动过的会话 |
| 云端保留 | 14 天 | 超期的日期目录会被删除 |
| 云端根目录 | `dsh-backup` | 云盘里的顶层目录名 |
| 每日随备份一起同步 | 开 | 关掉后同步只能手动触发 |
| 墓碑保留天数 | 30 | 期间内的删除会传播到另一端 |

---

## 工具

插件注册了 14 个工具，Agent 可以直接调：

| 工具 | 说明 |
|---|---|
| `wopan_status` | 登录状态、容量、上次备份结果 |
| `wopan_send_code` | 发登录短信验证码 |
| `wopan_verify` | 用验证码完成登录 |
| `wopan_set_token` | 直接写 access / refresh token |
| `wopan_list` | 列目录 |
| `wopan_mkdir` | 建目录 |
| `wopan_upload` | 传单个文件 |
| `wopan_download` | 取下载直链 |
| `wopan_delete` | 删文件 / 文件夹 |
| `wopan_detail` | 账号详情（容量、会员） |
| `wopan_backup` | 立刻备份，`dry_run` 只演练 |
| `wopan_backup_plan` | 预览这次会备份什么，不上传 |
| `wopan_sync` | 双向同步记忆层（人设 + 全部会话 + 记忆库），`dry_run` 演练 |
| `wopan_sync_status` | 上次同步结果、冲突清单、本地墓碑数 |

---

## 数据放在哪

```
<DSH_HOME>/
├─ cloud-drive-sync/
│  ├─ tokens.json      # 登录令牌，chmod 600
│  ├─ config.json      # 本地配置副本
│  ├─ state.json       # 上次备份结果、自动备份去重标记
│  └─ backup.log       # 追加式日志
├─ sessions/           # 备份源
└─ persona.md
```

`DSH_HOME` 未设置时用 `~/.dsh`。可以用 `WOPAN_HOME` 把整个数据目录挪到别处（测试 / 多实例）。

---

## 设计取舍

插件是纯 Node 实现，不依赖 bash、systemd 或任何 npm 包：

- 备份引擎在宿主进程内调度，跨平台可用，不依赖 `cron` 或 systemd timer。
- 云盘客户端是同包内的 ESM 模块，不引用 POSIX 绝对路径，换机器不用改代码。
- 宿主依赖（`schemastery`、`dsh-tools`）通过动态解析获取，拿不到时退回本地等价实现，避免一个 import 让整条插件失活。
- `webServer` 声明为可选依赖，headless 会话里的插件不会因等待该服务而卡在 pending。

细节写在对应文件的头部注释里。

---

## 恢复数据

插件只负责上传，还原是手动步骤：

1. 云盘里打开 `dsh-backup/sessions/<日期>/`，把 `*.jsonl.zstd` 下回来。
2. 文件名形如 `<会话目录名>__session.v4.jsonl.zstd`：把 `__` 前面的部分当目录名，后面的部分当文件名，放回 `<DSH_HOME>/sessions/<工作区转义名>/<会话目录名>/`。
3. 人设文件放回 `<DSH_HOME>/persona.md`（或你设置里配的文件名）。
4. 重启 DSH，会话列表里就能看到。

---

## 开发

```bash
node lib/selfcheck.mjs    # 静态自检：manifest / locale / 导出 / 打包白名单 / 写死的 POSIX 路径
node lib/clientcheck.mjs  # 客户端自检：把 client.js 的 factory 在 Node 里跑一遍
node lib/mockctx.mjs      # 假 ctx 跑 apply：抓激活期崩溃、工具重名、effect 不返回 cleanup
node lib/doctor.mjs       # 运行时诊断：路径解析、宿主依赖、令牌、备份源、云盘连通性
```

不用装 DSH 也能从命令行直接用：

```bash
node bin/wopan.mjs login 138xxxxxxxx   # 发验证码
node bin/wopan.mjs verify 138xxxxxxxx 123456
node bin/wopan.mjs plan                # 这次会备份什么
node bin/wopan.mjs backup --dry-run    # 演练
node bin/wopan.mjs backup              # 真传
node bin/wopan.mjs status
node bin/wopan.mjs doctor
```

全部输出 JSON。`backup` 的逐行日志走 stderr，退出码 0 成功 / 1 失败 / 2 未登录。

### 目录结构

```
dsh-cloud-drive-sync/
├─ index.js              宿主半端：14 个工具 + 每日定时 + 9 条设置页 HTTP 路由
├─ client.js             设置页面板（懒加载 factory，id 必须等于包名）
├─ cordis.patch.yml      loader 补丁，id 必须等于命名空间 cloud-drive-sync
├─ lib/
│  ├─ paths.mjs          所有路径的唯一来源
│  ├─ hostdeps.mjs       从宿主树解析 schemastery / dsh-tools，取不到就退到本地等价
│  ├─ store.mjs          剥 BOM 的读写、Windows 兼容的原子写
│  ├─ wopan-client.mjs   联通云盘 API 客户端（AES-CBC + md5 签名，零依赖）
│  ├─ backup.mjs         Node 版备份引擎（带 dry-run）
│  ├─ sync.mjs           双向同步引擎（三方合并 + 墓碑传播）
│  ├─ merge.mjs          零依赖按行三方合并（O(N·M) LCS）
│  ├─ tombstone.mjs      删除墓碑账本
│  ├─ selfcheck.mjs      发布前静态自检
│  ├─ clientcheck.mjs    客户端半端自检
│  ├─ mockctx.mjs        假 ctx 激活测试
│  ├─ packcheck.mjs      打包白名单自检
│  ├─ merge.test.mjs     三方合并单测（17 用例）
│  ├─ synccheck.mjs      同步范围自检（12 项断言，不联网）
│  └─ doctor.mjs         运行时诊断
├─ bin/wopan.mjs         命令行入口
├─ locale/{zh,en}.json   界面文案 + 插件展示元数据
├─ docs/DETAIL.md        插件详情页正文
└─ icon.svg              插件图标
```

---

## 许可

MIT，见 [LICENSE](LICENSE)。

联通云盘的接口来自对官方 App 的观察，本项目与联通官方无关。用它备份自己的数据，风险自负。
