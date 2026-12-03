/**
 * backup.mjs，DSH 插件 dsh-cloud-drive-sync 的「每日备份引擎」
 *
 * 为什么是纯 Node：
 *   Windows / macOS 上没有 bash，也没有 systemd，`find -mtime`、`stat -c%s`、
 *   `date +%F` 这类命令都不通用。用 node:fs / node:path / node:os 实现，
 *   三个平台共用一份代码，由插件自身的定时器调用。
 *
 * 契约（重要）：
 *   runBackup() / pruneOldSnapshots() **永不抛异常**。它们是给定时器、HTTP 路由、
 *   CLI 三个入口共用的，抛出去会打到宿主的未捕获异常处理里。所有错误（网络、
 *   令牌缺失、单文件读失败、目录无法创建）都必须收敛进返回值：
 *     - 致命错误（无法建目录、无法加载 client）→ { ok: false, exit_code: 1, error }
 *     - 有上传失败 / 令牌未配置                 → { ok: false, exit_code: 2 }
 *     - 全部成功                               → { ok: true,  exit_code: 0 }
 *
 * 日志安全：令牌、手机号、token 文件内容一律不落日志，只记「已配置 / 未配置」。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { DEFAULT_PERSONA_FILE, dshConfigPath, dshHome, logPath, profilePatchPath, tokensPath } from './paths.mjs';

/** 联通云盘根目录的 parentId 固定是 '0'（和 bash 脚本里的 LIST_ROOT 一致） */
const LIST_ROOT_ID = '0';

/** find_dir 的分页参数：每页 100，页面不满即停，最多翻 20 页（同 bash） */
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/** 日期目录名格式：sessions/2026-12-02 */
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 会话快照文件名：find -name 'session*.jsonl.zstd' */
const SESSION_FILE_RE = /^session.*\.jsonl\.zstd$/i;

/** 本地目录递归的最大深度，防止目录联接/符号链接成环时无限递归 */
const MAX_WALK_DEPTH = 8;

const DAY_MS = 86400_000;

// ---------------------------------------------------------------------------
// 路径与时间小工具
// ---------------------------------------------------------------------------

/**
 * DSH home。
 * 踩坑：paths.mjs 的 homeDir() 是**插件数据目录** `<DSH_HOME>/cloud-drive-sync`，
 * 不是 DSH home。备份源（sessions / 人设 / profiles）必须挂在 dshHome() 下面，
 * 用 homeDir() 会让所有备份源路径都多一层 cloud-drive-sync/，然后静默全部「不存在」。
 * 这里再做一层 try 兜底：paths.mjs 万一抛错，模块加载期也不能炸。
 */
function safeHome() {
  try {
    const dir = dshHome();
    if (dir && typeof dir === 'string') return dir;
  } catch {
    /* 落到下面的兜底 */
  }
  const fromEnv = String((typeof process !== 'undefined' && process.env && process.env.DSH_HOME) || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.dsh');
}

/** logPath() 同理：写日志失败不致命，但拿路径本身也不该让整个备份挂掉 */
function safeLogPath() {
  try {
    const file = logPath();
    if (file && typeof file === 'string') return file;
  } catch {
    /* 落到下面的兜底 */
  }
  return path.join(safeHome(), 'logs', 'wopan-backup.log');
}

/** 令牌文件路径；客户端可能自定义，优先问 client.tokensFile() */
function safeTokensPath(client) {
  try {
    if (client && typeof client.tokensFile === 'function') {
      const file = client.tokensFile();
      if (file && typeof file === 'string') return file;
    }
  } catch {
    /* 忽略，用 paths.tokensPath() 兜底 */
  }
  try {
    const file = tokensPath();
    if (file && typeof file === 'string') return file;
  } catch {
    /* 忽略 */
  }
  return '';
}

/** 本地时间 YYYY-MM-DD HH:mm:ss（日志行前缀，和 bash 的 date '+%F %T' 对齐） */
function localTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** 本地日期 YYYY-MM-DD，用作 sessions/<日期> 的目录名（bash 的 date +%Y-%m-%d） */
function localDateName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 远端路径统一用 '/'，这里把 Windows 的反斜杠也一律折成 '/' */
function normalizeRemoteDir(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\/{2,}/g, '/');
}

function remoteJoin(...parts) {
  return parts
    .filter((part) => part !== '' && part !== null && part !== undefined)
    .map((part) => normalizeRemoteDir(String(part)))
    .filter((part) => part !== '')
    .join('/');
}

/** '~' / '~/xxx' 展开（CLI 传进来的路径可能是这个形状） */
function expandHome(value) {
  if (typeof value !== 'string' || value === '') return '';
  if (value === '~') return safeHome();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(safeHome(), value.slice(2));
  }
  return value;
}

function toPositiveNumber(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/** 错误对象 → 一行可读文本；不打印 stack，避免把请求 URL 里的参数带进日志 */
function errorText(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  const code = err.code ? `${err.code}: ` : '';
  return `${code}${err.message || String(err)}`;
}

/**
 * 读文本文件并剥掉 UTF-8 BOM。
 * 踩坑：Windows 上手工编辑过的 .yml / .json 常带 BOM，读出来首个 key 会变成
 * '\uFEFFxxx'，后续解析/比较全部对不上。这里统一剥掉。
 */
function readTextNoBom(file) {
  const buf = fs.readFileSync(file);
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

// ---------------------------------------------------------------------------
// 日志器：一行同时进 log_lines、回调 log(line)、追加写 logPath()
// ---------------------------------------------------------------------------

function createLogger({ log, logFile, prefix = '' }) {
  const lines = [];
  const write = (content) => {
    const body = `${localTimestamp()} ${prefix ? `${prefix} ` : ''}${content}`;
    lines.push(body);
    if (typeof log === 'function') {
      // 调用方（定时器 / HTTP 路由）自己的 log 可能抛，绝不能传染给备份流程
      try {
        log(body);
      } catch {
        /* 忽略 */
      }
    }
    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, `${body}\n`, 'utf8');
      } catch {
        /* 日志写失败不致命 */
      }
    }
    return body;
  };
  return { write, lines };
}

// ---------------------------------------------------------------------------
// 远端目录工具：ensureDir / findDir（照搬 bash 的 find_dir 分页语义）
// ---------------------------------------------------------------------------

/**
 * 在 parentId 下按名字找一级子目录，返回 id；找不到返回 ''。
 * 分页：每页 100，页面不满则停，最多 20 页。
 * 注意：只认 type === '0' 的目录，同名文件不算命中，否则后续 upload 会传进一个文件 id。
 */
async function findDirId(client, parentId, name) {
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await client.list(String(parentId), page, PAGE_SIZE);
    const files = (res && Array.isArray(res.files) && res.files) || [];
    const hit = files.find((f) => f && String(f.name) === name && String(f.type) === '0');
    if (hit) return String(hit.id);
    if (files.length < PAGE_SIZE) return '';
  }
  return '';
}

/**
 * 确保 <parent>/<name> 存在并返回目录 id：先找，找不到才 mkdir（避免每天刷出一堆同名目录）。
 * mkdir 的返回值可能是字符串，也可能是 { directoryId }，两种都接。
 */
async function ensureDir(client, parentId, name, log) {
  const existing = await findDirId(client, parentId, name);
  if (existing) return existing;
  log(`创建远端目录 ${name} (parent=${parentId})`);
  const created = await client.mkdir(String(parentId), name);
  const id =
    typeof created === 'string'
      ? created
      : created && created.directoryId !== undefined
        ? String(created.directoryId)
        : '';
  if (!id) throw new Error(`无法定位/创建目录 ${name}`);
  return id;
}

// ---------------------------------------------------------------------------
// 默认固定清单（每天覆盖）→ <root>/server-config/
// ---------------------------------------------------------------------------

/**
 * 固定清单。全部 required: false，这些文件在某台机器上本来就可能不存在
 * （比如只有 web profile 没有 desktop profile），缺了只跳过，不算失败。
 * localPath 在模块加载时按 DSH home 展开；resolveManifest() 还会再做一次归一化。
 * 路径优先走 paths.mjs 的 helper，保持「路径只有一个来源」的规矩。
 */
function presetPath(fn, fallback) {
  try {
    const value = fn();
    if (value && typeof value === 'string') return value;
  } catch {
    /* 落到 fallback */
  }
  return fallback;
}

export const DEFAULT_MANIFEST = [
  {
    localPath: presetPath(() => profilePatchPath('web'), path.join(safeHome(), 'profiles', 'web', 'cordis.patch.yml')),
    remoteDir: 'server-config',
    remoteName: 'cordis.patch.yml',
    required: false,
  },
  {
    localPath: presetPath(
      () => profilePatchPath('desktop'),
      path.join(safeHome(), 'profiles', 'desktop', 'cordis.patch.yml'),
    ),
    remoteDir: 'server-config',
    remoteName: 'desktop-cordis.patch.yml',
    required: false,
  },
  {
    localPath: presetPath(() => dshConfigPath(), path.join(safeHome(), 'config.json')),
    remoteDir: 'server-config',
    remoteName: 'dsh-config.json',
    required: false,
  },
];

/**
 * 归一化清单条目。除了对象形式，也接受字符串（本地路径），字符串条目按
 * server-config/<basename> 处理，方便 CLI 临时追加文件。
 */
function normalizeManifestItem(raw, fallbackDir) {
  if (typeof raw === 'string') {
    const localPath = path.resolve(expandHome(raw));
    return {
      localPath,
      remoteDir: fallbackDir,
      remoteName: path.basename(localPath),
      required: false,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const expanded = expandHome(raw.localPath || raw.path || '');
  if (!expanded) return null;
  const localPath = path.resolve(expanded);
  const remoteDir = normalizeRemoteDir(raw.remoteDir || fallbackDir) || fallbackDir;
  const rawName = raw.remoteName || raw.name || path.basename(localPath);
  // 远端名不能带路径分隔符，否则会在远端被当成子目录（Windows 上还可能带反斜杠）
  const remoteName = String(rawName).split(/[\\/]/).filter(Boolean).pop() || path.basename(localPath);
  return {
    localPath,
    remoteDir,
    remoteName,
    required: raw.required === true,
  };
}

/**
 * 解析清单：返回归一化后的 items，以及其中本地不存在的 missing。
 * 不做任何 IO 之外的事：只 stat，不读内容、不联网。
 */
export function resolveManifest(opts = {}) {
  const options = opts || {};
  const fallbackDir = normalizeRemoteDir(options.remoteDir) || 'server-config';
  const source = Array.isArray(options.manifest) ? options.manifest : DEFAULT_MANIFEST;
  const items = [];
  const missing = [];
  for (const raw of source) {
    const item = normalizeManifestItem(raw, fallbackDir);
    if (!item) continue;
    items.push(item);
    let exists = false;
    try {
      exists = fs.statSync(item.localPath).isFile();
    } catch {
      exists = false;
    }
    if (!exists) missing.push({ localPath: item.localPath, remoteName: item.remoteName, required: item.required });
  }
  return { items, missing };
}

/**
 * 预览这次备份会包含什么，**纯本地、同步、不联网**。
 * index.js 的 wopan_backup_plan 工具和 /cloud-drive-sync/api/plan 路由都是直接
 * `mod.describePlan(...)` 同步取值再展开，所以这里不能是 async。
 *
 * 返回字段对齐客户端面板的读法：
 *   memory(bool) / session_count / config_files[] / session_days / retention_days / remote_root
 * 另外多给 sessions[]（逐个文件的大小与远端名）和 total_bytes，方便 CLI 打印。
 */
export function describePlan(opts = {}) {
  const options = opts || {};
  const sessionDays = toPositiveNumber(options.sessionDays, 7);
  const retentionDays = toPositiveNumber(options.retentionDays, 14);
  const rootDir = normalizeRemoteDir(options.rootDir) || 'dsh-backup';
  const home = safeHome();
  const sessionsDir = path.resolve(expandHome(options.sessionsDir) || path.join(home, 'sessions'));
  const personaFile = path.resolve(
    expandHome(options.personaFile) || path.join(home, DEFAULT_PERSONA_FILE),
  );

  const persona = { local_path: personaFile, exists: false, size: 0 };
  try {
    const stat = fs.statSync(personaFile);
    if (stat.isFile()) {
      persona.exists = true;
      persona.size = stat.size;
    }
  } catch {
    /* 不存在就是不存在，预览不报错 */
  }

  const { items, missing } = resolveManifest({ manifest: options.manifest });
  const configFiles = [];
  for (const item of items) {
    const hit = missing.find((m) => m.localPath === item.localPath);
    let size = 0;
    if (!hit) {
      try {
        size = fs.statSync(item.localPath).size;
      } catch {
        size = 0;
      }
    }
    configFiles.push({
      local_path: item.localPath,
      remote_path: remoteJoin(rootDir, item.remoteDir, item.remoteName),
      exists: !hit,
      size,
      required: item.required,
    });
  }

  // 会话扫描失败不该让「预览」整页挂掉，最多在这次预览里看不到会话
  let sessions = [];
  try {
    sessions = collectSessionFiles(sessionsDir, Date.now() - sessionDays * DAY_MS, () => {});
  } catch {
    sessions = [];
  }

  const today = localDateName();
  const sessionsTotal = sessions.reduce((sum, item) => sum + item.size, 0);
  const configTotal = configFiles.reduce((sum, item) => sum + item.size, 0);
  const totalBytes = (persona.exists ? persona.size : 0) + sessionsTotal + configTotal;

  return {
    dry_run: true,
    memory: persona.exists,
    persona: {
      local_path: persona.local_path,
      remote_path: remoteJoin(rootDir, 'memory', path.basename(personaFile)),
      exists: persona.exists,
      size: persona.size,
    },
    session_count: sessions.length,
    sessions: sessions.map((item) => ({
      local_path: item.localPath,
      remote_path: remoteJoin(rootDir, `sessions/${today}`, item.remoteName),
      size: item.size,
    })),
    config_files: configFiles,
    total_bytes: totalBytes,
    session_days: sessionDays,
    retention_days: retentionDays,
    remote_root: rootDir,
    remote_paths: {
      root: rootDir,
      memory: remoteJoin(rootDir, 'memory'),
      sessions: remoteJoin(rootDir, 'sessions'),
      today: remoteJoin(rootDir, 'sessions', today),
      config: remoteJoin(rootDir, 'server-config'),
    },
    sessions_dir: sessionsDir,
    today,
    generated_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// dry-run 假 client：绝不触网，也不要求机器上有令牌
// ---------------------------------------------------------------------------

function createDryRunClient() {
  return {
    async list() {
      return { files: [] };
    },
    async mkdir() {
      return '(dry-run)';
    },
    async uploadFile() {
      return { ok: true };
    },
    async deleteFiles() {
      return null;
    },
    async ensureToken() {
      return { ok: true };
    },
    async accountDetail() {
      return null;
    },
    tokensFile() {
      return safeTokensPath(null);
    },
  };
}

/** 默认 client 懒加载：dry-run 与「令牌未配置」两条路径都不需要它 */
async function loadDefaultClient() {
  const mod = await import('./wopan-client.mjs');
  const client = mod && typeof mod.list === 'function' ? mod : mod && mod.default;
  if (!client || typeof client.list !== 'function' || typeof client.uploadFile !== 'function') {
    throw new Error('wopan-client 模块缺少 list/uploadFile 导出');
  }
  return client;
}

/**
 * 这一轮到底能不能真上传。
 *
 * 令牌是否就绪：只看令牌文件在不在、大小是否 > 0。绝不读内容，绝不把内容或
 * 手机号写进日志（日志里只记 tokens_configured=0/1）。
 *
 * 例外：**显式注入的 client 不走令牌闸门**。注入是测试 / CLI 直连用的，调用方
 * 自己负责凭据；否则单测为了跑一次上传得先伪造一个令牌文件，很容易让人把
 * 「测试没覆盖上传」当成「上传逻辑坏了」。
 */
function tokensReadyFor(opts) {
  if (opts && opts.client) return true;
  return tokensLookConfigured(null);
}

function tokensLookConfigured(client) {
  if (client && typeof client.tokensFile !== 'function') return true;
  const file = safeTokensPath(client);
  if (!file) return false;
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 本地 sessions 递归扫描（自己写，不用 find / 不 shell 出去）
// ---------------------------------------------------------------------------

/**
 * 递归收集 sessions 目录下最近 sessionDays 天内改动过的 session*.jsonl.zstd。
 * - 用 readdirSync(dir, { withFileTypes: true })，不跟随符号链接（Windows 的目录联接会成环）
 * - 大小/时间取 statSync()，不用 shell 的 stat
 * - 深度上限 MAX_WALK_DEPTH 再兜一层
 */
function collectSessionFiles(rootDir, cutoffMs, log) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // 权限不足 / 目录正被占用：记一行继续，不让整轮备份失败
      log(`警告：无法读取会话目录 ${dir} (${errorText(err)})`);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SESSION_FILE_RE.test(entry.name)) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (err) {
        log(`警告：无法读取会话文件 ${full} (${errorText(err)})`);
        continue;
      }
      if (stat.mtimeMs < cutoffMs) continue;
      found.push({
        localPath: full,
        fileName: entry.name,
        // 踩坑：sessions 下 50 多个文件全叫 session.v4.jsonl.zstd，直接上传会互相覆盖；
        // 远端名加父目录名（= 会话 id）前缀来区分。
        remoteName: `${path.basename(dir)}__${entry.name}`.replace(/[\\/]+/g, '_'),
        size: stat.size,
      });
    }
  };
  walk(rootDir, 0);
  return found;
}

// ---------------------------------------------------------------------------
// 清理：只做 14 天超期 sessions/<日期>
// ---------------------------------------------------------------------------

/**
 * 清理内部实现，runBackup 与 pruneOldSnapshots 共用。
 * 找不到根目录 / sessions 目录都不算错误（第一次跑、或者手动删过），记一行就返回。
 */
async function pruneInternal({ client, log, rootDir, retentionDays }) {
  const pruned = [];
  try {
    const rootId = await findDirId(client, LIST_ROOT_ID, rootDir);
    if (!rootId) {
      log(`未找到远端根目录 ${rootDir}，跳过超期清理`);
      return { pruned };
    }
    const sessionsId = await findDirId(client, rootId, 'sessions');
    if (!sessionsId) {
      log(`未找到远端目录 ${rootDir}/sessions，跳过超期清理`);
      return { pruned };
    }

    // 日期目录数量有限（理论上几十个），但仍按 100/页翻，最多 20 页
    const dayDirs = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const res = await client.list(String(sessionsId), page, PAGE_SIZE);
      const files = (res && Array.isArray(res.files) && res.files) || [];
      for (const f of files) {
        if (!f || String(f.type) !== '0') continue;
        const name = String(f.name || '');
        if (!DATE_DIR_RE.test(name)) continue;
        dayDirs.push({ id: String(f.id), name });
      }
      if (files.length < PAGE_SIZE) break;
    }

    const cutoff = Date.now() - retentionDays * DAY_MS;
    const stale = dayDirs.filter((d) => {
      const at = Date.parse(`${d.name}T00:00:00Z`);
      // 名字匹配但日期非法（如 2026-13-45）时不要误删
      return Number.isFinite(at) && at < cutoff;
    });
    if (stale.length === 0) {
      log(`无超过 ${retentionDays} 天的会话快照目录需要清理`);
      return { pruned };
    }

    const ids = stale.map((d) => d.id);
    const namesById = new Map(stale.map((d) => [d.id, d.name]));
    try {
      await client.deleteFiles(ids, []);
      for (const id of ids) pruned.push(namesById.get(id) || id);
      log(`已清理超期会话目录 ${stale.length} 个: ${pruned.join(', ')}`);
    } catch (err) {
      // 批量删除失败时退化成逐个删：避免一个坏 id 让整批（含正常目录）全部留着
      log(`批量清理失败（${errorText(err)}），改为逐个删除`);
      for (const item of stale) {
        try {
          await client.deleteFiles([item.id], []);
          pruned.push(item.name);
          log(`已清理超期会话目录 ${item.name}`);
        } catch (subErr) {
          log(`清理失败 ${item.name}: ${errorText(subErr)}`);
        }
      }
    }
    return { pruned };
  } catch (err) {
    return { pruned, error: errorText(err) };
  }
}

/**
 * 只做 14 天清理，不备份。给「手动清理」按钮 / CLI 子命令用。
 * 永不抛异常：错误进 { error }。
 */
export async function pruneOldSnapshots(options = {}) {
  const opts = options || {};
  const retentionDays = toPositiveNumber(opts.retentionDays, 14);
  const rootDir = normalizeRemoteDir(opts.rootDir) || 'dsh-backup';
  const logger = createLogger({ log: opts.log, logFile: safeLogPath() });
  const log = logger.write;

  try {
    const client = opts.client || (await loadDefaultClient());
    if (!tokensReadyFor(opts)) {
      log('令牌未配置：无法清理远端超期目录');
      return { pruned: [], error: '令牌未配置' };
    }
    log(`=== 清理超期会话快照（保留 ${retentionDays} 天） ===`);
    const { pruned, error } = await pruneInternal({ client, log, rootDir, retentionDays });
    if (error) {
      log(`清理出错: ${error}`);
      return { pruned, error };
    }
    log('=== 清理结束 ===');
    return { pruned };
  } catch (err) {
    const message = errorText(err);
    log(`清理出错: ${message}`);
    return { pruned: [], error: message };
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 执行一次备份。永不抛异常。
 * @param {object} [options]
 * @returns {Promise<object>} 见模块契约（ok / exit_code / uploaded / failed / remote / ...）
 */
export async function runBackup(options = {}) {
  const opts = options || {};
  const startedAt = new Date();
  const dryRun = opts.dryRun === true;
  const sessionDays = toPositiveNumber(opts.sessionDays, 7);
  const retentionDays = toPositiveNumber(opts.retentionDays, 14);
  const rootDir = normalizeRemoteDir(opts.rootDir) || 'dsh-backup';
  const today = localDateName(startedAt);
  const home = safeHome();
  const sessionsDir = path.resolve(expandHome(opts.sessionsDir) || path.join(home, 'sessions'));
  const personaFile = path.resolve(
    expandHome(opts.personaFile) || path.join(home, DEFAULT_PERSONA_FILE),
  );

  const logger = createLogger({
    log: opts.log,
    logFile: safeLogPath(),
    // dry-run 每行都带 [dry-run] 前缀，方便在混合日志里一眼分出来
    prefix: dryRun ? '[dry-run]' : '',
  });
  const log = logger.write;

  const result = {
    ok: false,
    exit_code: 1,
    log_lines: logger.lines,
    log_file: safeLogPath(),
    uploaded: [],
    skipped: [],
    failed: [],
    remote: { root: '', memory: '', sessions: '', today: '', config: '' },
    session_count: 0,
    pruned: [],
    dry_run: dryRun,
    started_at: startedAt.toISOString(),
    finished_at: startedAt.toISOString(),
    error: undefined,
  };

  let client = null;
  // canUpload = 真的会发上传请求；dry-run 和「令牌未配置」都为 false
  let canUpload = false;

  try {
    const tokensReady = tokensReadyFor(opts);
    log(`=== 备份开始 (dry-run=${dryRun}, tokens_configured=${tokensReady ? 1 : 0}) ===`);

    if (dryRun) {
      client = createDryRunClient();
      // 占位：dry-run 不联网，所有远端 id 都给 '(dry-run)'
      result.remote = {
        root: '(dry-run)',
        memory: '(dry-run)',
        sessions: '(dry-run)',
        today: '(dry-run)',
        config: '(dry-run)',
      };
      log(`假定远端结构 ${rootDir}/{memory,sessions/${today},server-config} 已存在，仅演算，不建目录`);
    } else if (!tokensReady) {
      // 关键：只在这里判一次。绝不能每个文件都抛一次错（bash 版靠 exit code 兜，
      // Node 版若逐文件抛会刷满日志、也会让定时器误以为每次都是网络故障）。
      result.remote = {
        root: '(dry-run)',
        memory: '(dry-run)',
        sessions: '(dry-run)',
        today: '(dry-run)',
        config: '(dry-run)',
      };
      log('令牌未配置：只演算目录结构（不建目录、不上传）');
      result.ok = false;
      result.exit_code = 2;
    } else {
      client = opts.client || (await loadDefaultClient());
      canUpload = true;
    }

    if (canUpload) {
      result.remote.root = await ensureDir(client, LIST_ROOT_ID, rootDir, log);
      result.remote.memory = await ensureDir(client, result.remote.root, 'memory', log);
      result.remote.sessions = await ensureDir(client, result.remote.root, 'sessions', log);
      result.remote.today = await ensureDir(client, result.remote.sessions, today, log);
      result.remote.config = await ensureDir(client, result.remote.root, 'server-config', log);
    }

    const dirCache = new Map();
    /** remoteDir（如 'server-config' / 'sessions/2026-12-02'）→ 目录 id */
    const resolveRemoteDirId = async (remoteDir) => {
      const clean = normalizeRemoteDir(remoteDir) || 'server-config';
      if (dirCache.has(clean)) return dirCache.get(clean);
      let id;
      if (clean === 'memory') id = result.remote.memory;
      else if (clean === 'server-config') id = result.remote.config;
      else if (clean === 'sessions') id = result.remote.sessions;
      else if (clean === `sessions/${today}`) id = result.remote.today;
      else {
        // 自定义多级远端目录：逐级 ensureDir
        id = result.remote.root;
        for (const segment of clean.split('/')) {
          id = await ensureDir(client, id, segment, log);
        }
      }
      dirCache.set(clean, id);
      return id;
    };

    /**
     * 上传单文件。任何失败都只记录，不中断整轮。
     * 返回 'uploaded' | 'skipped' | 'failed' | 'pending'
     */
    const uploadOne = async (localPath, remoteDir, remoteName, { text = false } = {}) => {
      const remotePath = remoteJoin(rootDir, remoteDir, remoteName);
      let stat;
      try {
        stat = fs.statSync(localPath);
      } catch {
        log(`跳过不存在的文件 ${localPath}`);
        result.skipped.push(remotePath);
        return 'skipped';
      }
      if (!stat.isFile()) {
        log(`跳过非普通文件 ${localPath}`);
        result.skipped.push(remotePath);
        return 'skipped';
      }
      // 配置类文本先试读一次：能提前暴露 EBUSY / EAUTH / 被占用（Windows 上很常见），
      // 读取统一 utf8 并剥 BOM。会话快照是 zstd 二进制，只 stat 不读内容。
      if (text) {
        try {
          readTextNoBom(localPath);
        } catch (err) {
          const message = errorText(err);
          log(`读取失败 ${localPath}: ${message}`);
          result.failed.push({ path: remotePath, error: message });
          return 'failed';
        }
      }
      if (!canUpload) {
        // dry-run / 无令牌：只演算
        log(`上传 ${localPath} -> ${remotePath} (${stat.size} bytes)`);
        return 'pending';
      }
      try {
        await client.uploadFile(localPath, await resolveRemoteDirId(remoteDir), remoteName);
      } catch (err) {
        const message = errorText(err);
        log(`上传失败 ${remoteName}: ${message}`);
        result.failed.push({ path: remotePath, error: message });
        return 'failed';
      }
      log(`已上传 ${remotePath} (${stat.size} bytes)`);
      result.uploaded.push(remotePath);
      return 'uploaded';
    };

    // --- 1) 人设文档 -------------------------------------------------------
    const personaReachable = (() => {
      try {
        return fs.statSync(personaFile).isFile();
      } catch {
        return false;
      }
    })();
    if (!personaReachable) {
      // 和人设文件缺失相比，这更像是「这台机器没装这个角色」的正常情况，不算失败
      log(`警告：人设文档不存在，跳过 ${personaFile}`);
      result.skipped.push(remoteJoin(rootDir, 'memory', path.basename(personaFile)));
    } else {
      await uploadOne(personaFile, 'memory', path.basename(personaFile), { text: true });
    }

    // --- 2) 最近 N 天改动的会话快照 ---------------------------------------
    let sessionCandidates = [];
    try {
      sessionCandidates = collectSessionFiles(sessionsDir, Date.now() - sessionDays * DAY_MS, log);
    } catch (err) {
      log(`警告：扫描会话目录失败 ${sessionsDir} (${errorText(err)})`);
    }
    result.session_count = sessionCandidates.length;
    for (const item of sessionCandidates) {
      await uploadOne(item.localPath, `sessions/${today}`, item.remoteName);
    }
    log(`本轮 sessions 待备份（${sessionDays}天内改动）: ${result.session_count} 个`);

    // --- 3) 固定清单 → server-config（每天覆盖）----------------------------
    const { items, missing } = resolveManifest({ manifest: opts.manifest });
    for (const miss of missing) {
      log(`清单文件不存在，跳过 ${miss.localPath}`);
    }
    for (const item of items) {
      if (missing.some((m) => m.localPath === item.localPath)) {
        result.skipped.push(remoteJoin(rootDir, item.remoteDir, item.remoteName));
        continue;
      }
      await uploadOne(item.localPath, item.remoteDir, item.remoteName, { text: true });
    }

    // --- 4) 清理超期会话目录 ----------------------------------------------
    if (canUpload) {
      const cleanup = await pruneInternal({ client, log, rootDir, retentionDays });
      result.pruned = cleanup.pruned;
      if (cleanup.error) {
        // 清理失败不算致命：备份本身已经完成，只是历史没删掉
        log(`警告：超期清理未完成 (${cleanup.error})`);
      }
    } else {
      log(`跳过 ${retentionDays} 天超期会话目录清理（未实际上传）`);
    }

    if (canUpload) {
      result.ok = result.failed.length === 0;
      result.exit_code = result.ok ? 0 : 2;
    } else if (dryRun) {
      // dry-run 的语义是「演算成功」，即使本机没有令牌也要报 0，
      // 否则定时器的 --dry-run 自检永远显示失败，看不出到底是逻辑错还是没令牌。
      result.ok = result.failed.length === 0;
      result.exit_code = result.ok ? 0 : 2;
    }
    // 「令牌未配置」分支已在上面把 ok/exit_code 钉成 false/2，这里不再覆盖
    log('=== 备份结束 ===');
    return result;
  } catch (err) {
    // 兜底：任何漏网之鱼都变成 exit 1，绝不向调用方抛
    const message = errorText(err);
    result.ok = false;
    result.exit_code = 1;
    result.error = message;
    log(`致命错误: ${message}`);
    log('=== 备份结束 ===');
    return result;
  } finally {
    result.finished_at = new Date().toISOString();
  }
}

export default { DEFAULT_MANIFEST, resolveManifest, describePlan, runBackup, pruneOldSnapshots };
