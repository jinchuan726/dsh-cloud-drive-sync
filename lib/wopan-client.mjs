/**
 * wopan-client.mjs — 联通云盘（沃盘）纯 JS 客户端（ESM 版）。
 *
 * 这是 DSH 插件 dsh-cloud-drive-sync 的内置客户端，移植自 qhappyc/wopan-cf-worker，
 * 零依赖：只用 Node 内置能力（node:fs / node:path / node:crypto）。
 *
 * 与上游的对应关系：
 *   - Cloudflare Workers KV            → 本地 JSON 令牌文件（路径由 ./paths.mjs 决定，即插件自己家目录）
 *   - Cloudflare crypto.subtle          → node:crypto 的 webcrypto（仍是 WebCrypto 语义，AES-CBC/MD5 结果一致）
 *   - Workers Response/Stream           → Node Buffer + 全局 fetch / FormData / Blob
 *   - RSP_CODE=9999                     → 自动用 refreshToken 换新令牌并重发一次
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { tokensPath } from './paths.mjs';

const { webcrypto } = crypto;

// ---------------------------------------------------------------------------
// 常量（与上游源码一致）
// ---------------------------------------------------------------------------
const CHANNEL_WOHOME = 'wohome';
const CHANNEL_API_USER = 'api-user';
const CLIENT_ID = '1001000021';
const CLIENT_SECRET = 'XFmi9GS2hzk98jGX';
const LOGIN_CLIENT_ID = '1001000035';
const LOGIN_CLIENT_SECRET = 'iELf0UL07o6I8eRK';
const APP_ID = '10000001';
const DEFAULT_BASE_URL = 'https://panservice.mail.wo.cn';
const DEFAULT_ZONE_URL = 'https://tjupload.pan.wo.cn';
const IV = 'wNSOYIB1k1DjY5lA';
const PART_SIZE = 8 * 1024 * 1024; // 8MB 分片
const UPLOAD_RETRY_TIMES = 2;

class WopanError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'WopanError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// 通用辅助（照抄上游语义）
// ---------------------------------------------------------------------------
function utf8(value) { return Buffer.from(String(value), 'utf8'); }
function md5(input) { return crypto.createHash('md5').update(String(input), 'utf8').digest('hex'); }
function b64(bytes) { return Buffer.from(bytes).toString('base64'); }
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

function pickString(obj, paths) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const p of paths) {
    const v = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

async function encryptParamWithKey(rawKey, param) {
  const key = await webcrypto.subtle.importKey('raw', utf8(rawKey), 'AES-CBC', false, ['encrypt']);
  const enc = await webcrypto.subtle.encrypt(
    { name: 'AES-CBC', iv: utf8(IV) }, key, utf8(JSON.stringify(param)),
  );
  return b64(new Uint8Array(enc));
}
async function decryptParamWithKey(rawKey, content) {
  const key = await webcrypto.subtle.importKey('raw', utf8(rawKey), 'AES-CBC', false, ['decrypt']);
  const bytes = new Uint8Array(Buffer.from(content, 'base64'));
  const dec = await webcrypto.subtle.decrypt({ name: 'AES-CBC', iv: utf8(IV) }, key, bytes);
  return Buffer.from(dec).toString('utf8');
}
function encryptParam(token, param) { return encryptParamWithKey(String(token).slice(0, 16), param); }
function decryptParam(token, content) { return decryptParamWithKey(String(token).slice(0, 16), content); }

function commonHeaders() {
  return {
    Origin: 'https://pan.wo.cn',
    Referer: 'https://pan.wo.cn/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/114 Safari/537.36',
  };
}
function calHeader(channel, key) {
  const resTime = Date.now();
  const reqSeq = Math.floor(Math.random() * 8999) + 100000;
  const version = '';
  return { key, resTime, reqSeq, channel, sign: md5(`${key}${resTime}${reqSeq}${channel}${version}`), version };
}
function fileType(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  if (['jpg','jpeg','png','gif','webp','bmp','tiff','tif','psd','raw','tga','livp','heic','ico'].includes(ext)) return '1';
  if (['asf','avi','dv','flv','mkv','mov','mp4','rm','swf','ts','vob','wmv','rmvb','mpg','webm','ogv','m4v','f4v','3gp','m3u8','dat','m3us'].includes(ext)) return '2';
  if (['ac3','flac','m4a','mp2','mp3','wav','wma','ape','mpc','tta','ogg','amr','aac','aiff','au','mka','wv'].includes(ext)) return '3';
  if (['txt','rtf','doc','docx','ppt','pptx','xls','xlsx','md','pdf','hlp','csv'].includes(ext)) return '4';
  return '5';
}
function formatBatchNo(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
function randomChars(length) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}
async function parseJson(res, fallback) {
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  if (!res.ok) throw new WopanError(`${fallback}: ${typeof data === 'string' ? data : JSON.stringify(data)}`, res.status);
  return data;
}

// ---------------------------------------------------------------------------
// 令牌持久化（替代 Workers KV）：插件自己家目录下的 tokens.json，chmod 600
//
// 路径每次读写时现调 tokensPath()，不缓存，这样改了 WOPAN_TOKENS_PATH /
// WOPAN_HOME / DSH_HOME 之后立刻生效，不用重启进程。
// 读不到 / 写不进都不抛：令牌缺失只是"未登录"，插件应该给出清晰提示而不是崩掉。
// ---------------------------------------------------------------------------

/** 当前令牌文件路径（导出给 CLI / 诊断用） */
export function tokensFile() {
  return tokensPath();
}

function readTokensFile() {
  try {
    const raw = fs.readFileSync(tokensPath(), 'utf8');
    const obj = JSON.parse(raw);
    return {
      accessToken: typeof obj.accessToken === 'string' ? obj.accessToken : '',
      refreshToken: typeof obj.refreshToken === 'string' ? obj.refreshToken : '',
      expiresAt: typeof obj.expiresAt === 'number' ? obj.expiresAt : null,
    };
  } catch {
    return { accessToken: '', refreshToken: '', expiresAt: null };
  }
}
function writeTokensFile(tokens) {
  try {
    const dest = tokensPath();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      accessToken: tokens.accessToken || '',
      refreshToken: tokens.refreshToken || '',
      expiresAt: tokens.expiresAt || null,
    }, null, 2), 'utf8');
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows 不支持 POSIX 权限位，失败属预期
    }
    try {
      fs.renameSync(tmp, dest);
    } catch {
      // Windows 上 rename 目标已存在时会失败（EEXIST/EPERM），删掉再重试一次
      fs.rmSync(dest, { force: true });
      fs.renameSync(tmp, dest);
    }
    try {
      fs.chmodSync(dest, 0o600);
    } catch {
      // Windows 不支持 POSIX 权限位，失败属预期
    }
    return true;
  } catch {
    // 写不进令牌（只读目录、权限不足等）：不崩，调用方继续按"未登录"处理
    return false;
  }
}
function expiryFrom(data) {
  const secs = pickNumber(data, ['expiresIn', 'expires_in', 'expireIn', 'expire_in']);
  if (secs != null) return Date.now() + secs * 1000;
  const abs = pickNumber(data, ['expiresAt', 'expireTime', 'expiration', 'expire_at']);
  if (abs != null) return abs > 1e12 ? abs : abs * 1000;
  return null;
}
function pickNumber(obj, paths) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const p of paths) {
    const v = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// WopanClient，核心逻辑（照搬上游，CF 专有 API 已替换）
// ---------------------------------------------------------------------------
class WopanClient {
  constructor(tokens, cfg) {
    this.cfg = cfg || {};
    this.baseUrl = (this.cfg.baseUrl || process.env.WOPAN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const zoneOverride = (this.cfg.zoneUrl || process.env.WOPAN_ZONE_URL || '').replace(/\/+$/, '');
    this.configuredZoneUrl = zoneOverride && zoneOverride !== DEFAULT_ZONE_URL ? zoneOverride : null;
    this.discoveredZoneUrl = null;
    this.accessToken = tokens.accessToken || '';
    this.refreshToken = tokens.refreshToken || '';
    this.expiresAt = tokens.expiresAt || null;
    this.spaceType = String(this.cfg.spaceType || process.env.WOPAN_SPACE_TYPE || '0');
    this.familyId = String(this.cfg.familyId || process.env.WOPAN_FAMILY_ID || '');
    this.defaultFamilyId = undefined;
    // 构造期不能校验令牌：setTokens() 必须能在空令牌状态下注入令牌。
    // 校验推迟到 ensureToken()/实际请求处，保证 detail 等命令仍给出明确错误。
  }

  _save() { writeTokensFile({ accessToken: this.accessToken, refreshToken: this.refreshToken, expiresAt: this.expiresAt }); }

  async refreshAccessToken() {
    if (!this.refreshToken) throw new WopanError('refreshToken 未配置，无法刷新令牌');
    const data = await this.requestApiUser('AppRefreshToken', {
      refreshToken: this.refreshToken,
      clientSecret: CLIENT_SECRET,
    });
    const accessToken = pickString(data, ['access_token', 'accessToken']);
    const refreshToken = pickString(data, ['refresh_token', 'refreshToken']);
    if (!accessToken || !refreshToken) throw new WopanError('refresh token 响应缺少令牌');
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.expiresAt = expiryFrom(data);
    this._save();
    return data;
  }

  getToken() { return this.accessToken; }
  setTokens(t) {
    if (t && typeof t.accessToken === 'string' && t.accessToken) this.accessToken = t.accessToken;
    if (t && typeof t.refreshToken === 'string') this.refreshToken = t.refreshToken;
    if (t && (t.expiresAt === null || typeof t.expiresAt === 'number')) this.expiresAt = t.expiresAt;
    this._save();
    return { accessToken: this.accessToken, refreshToken: this.refreshToken, expiresAt: this.expiresAt };
  }
  async ensureToken() {
    if (this.accessToken.length < 16) {
      throw new WopanError('未配置 access token：请先运行 node cli.js send-code / verify，或写入 tokens.json（accessToken 至少 16 字符）');
    }
    if (this.expiresAt && Date.now() + 30 * 1000 >= this.expiresAt) {
      await this.refreshAccessToken();
    }
    return this.accessToken;
  }

  async requestWoHome(key, param, retry = true) {
    return this.requestWoHomeWithBody(key, param, { secret: true }, retry);
  }
  async requestWoHomeWithBody(key, param, bodyExtra, retry = true) {
    await this.ensureToken();
    const header = calHeader(CHANNEL_WOHOME, key);
    const useClientSecret = bodyExtra.secretType === 'clientSecret';
    const encryptedParam = useClientSecret
      ? await encryptParamWithKey(CLIENT_SECRET, param)
      : await encryptParam(this.accessToken, param);
    const body = { ...bodyExtra, param: encryptedParam };
    const res = await fetch(`${this.baseUrl}/${CHANNEL_WOHOME}/dispatcher`, {
      method: 'POST',
      headers: { ...commonHeaders(), Accesstoken: this.accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ header, body }),
    });
    const payload = await parseJson(res, 'wopan 请求失败');
    if (payload.STATUS !== '200') throw new WopanError(`wopan status ${payload.STATUS}: ${payload.MSG || ''}`);
    const rsp = payload.RSP;
    if (!rsp) throw new WopanError('响应缺少 RSP');
    if (rsp.RSP_CODE !== '0000') {
      // RSP_CODE=9999：令牌过期，换新令牌后重发一次（retry 只允许一次，避免死循环）
      if (retry && rsp.RSP_CODE === '9999' && this.refreshToken) {
        await this.refreshAccessToken();
        return this.requestWoHomeWithBody(key, param, bodyExtra, false);
      }
      throw new WopanError(`wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ''}`);
    }
    const data = rsp.DATA;
    if (typeof data === 'string') {
      if (data.length === 0) return null;
      const decrypted = useClientSecret
        ? await decryptParamWithKey(CLIENT_SECRET, data)
        : await decryptParam(this.accessToken, data);
      return JSON.parse(decrypted);
    }
    return data ?? null;
  }

  async requestApiUser(key, param) {
    const header = calHeader(CHANNEL_API_USER, key);
    const body = { clientId: CLIENT_ID, secret: true, param: await encryptParamWithKey(CLIENT_SECRET, param) };
    const res = await fetch(`${this.baseUrl}/${CHANNEL_API_USER}/dispatcher`, {
      method: 'POST',
      headers: { ...commonHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ header, body }),
    });
    const payload = await parseJson(res, 'wopan api-user 请求失败');
    if (payload.STATUS !== '200') throw new WopanError(`wopan status ${payload.STATUS}: ${payload.MSG || ''}`);
    const rsp = payload.RSP;
    if (!rsp) throw new WopanError('api-user 响应缺少 RSP');
    if (rsp.RSP_CODE !== '0000') throw new WopanError(`wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ''}`);
    const data = rsp.DATA;
    if (typeof data === 'string') return JSON.parse(await decryptParamWithKey(CLIENT_SECRET, data));
    return data ?? null;
  }

  async resolveFamilyId() {
    if (this.spaceType === '1') return this.familyId;
    if (this.defaultFamilyId === undefined) {
      const data = await this.requestWoHome('FamilyUserCurrentEncode', { clientId: CLIENT_ID });
      const homeId = (data && (data.defaultHomeId ?? data.defaultFamilyId)) || '';
      this.defaultFamilyId = String(homeId);
    }
    return this.defaultFamilyId;
  }

  async list(parentId, page, pageSize) {
    const param = {
      spaceType: this.spaceType,
      parentDirectoryId: String(parentId || '0'),
      pageNum: Number(page) || 0,
      pageSize: Number(pageSize) || 50,
      sortRule: 0,
      clientId: CLIENT_ID,
    };
    if (this.spaceType === '1') param.familyId = this.familyId;
    const data = await this.requestWoHome('QueryAllFiles', param);
    return data && typeof data === 'object' ? data : { files: [] };
  }

  async mkdir(parentId, name) {
    const param = {
      spaceType: this.spaceType,
      familyId: await this.resolveFamilyId(),
      parentDirectoryId: String(parentId || '0'),
      directoryName: String(name || ''),
      clientId: CLIENT_ID,
    };
    const data = await this.requestWoHome('CreateDirectory', param);
    if (!data || typeof data !== 'object') throw new WopanError('mkdir 返回数据异常');
    const id = pickString(data, ['directoryId', 'id', 'fileFolderId', 'dirId', 'directoryID']);
    if (!id) throw new WopanError(`mkdir 未返回 directoryId: ${JSON.stringify(data)}`);
    return id;
  }

  async deleteFiles(dirList, fileList) {
    const param = {
      spaceType: this.spaceType,
      vipLevel: '0',
      dirList: Array.isArray(dirList) ? dirList : [],
      fileList: Array.isArray(fileList) ? fileList : [],
      clientId: CLIENT_ID,
      familyId: await this.resolveFamilyId(),
    };
    return this.requestWoHome('DeleteFile', param);
  }

  async getDownloadUrls(fids) {
    if (!fids.length) return [];
    const data = await this.requestWoHome('GetDownloadUrlV2', { type: '1', fidList: fids, clientId: CLIENT_ID });
    const list = (data && data.list) || [];
    return list
      .filter((it) => typeof it.fid === 'string' && typeof it.downloadUrl === 'string')
      .map((it) => ({ fid: it.fid, url: it.downloadUrl }));
  }
  async downloadUrl(fid, name) {
    const urls = await this.getDownloadUrls([String(fid)]);
    const found = urls.find((u) => u.fid === String(fid))?.url || urls[0]?.url;
    if (!found) throw new WopanError('未找到下载直链');
    return found; // 调用方据此回 302 / 直接流式下载
  }

  async getUploadBaseUrl() {
    if (this.configuredZoneUrl) return this.configuredZoneUrl;
    if (this.discoveredZoneUrl) return this.discoveredZoneUrl;
    try {
      const data = await this.requestWoHomeWithBody('GetZoneInfo', { appId: APP_ID }, { key: true });
      const url = pickString(data, ['url']);
      if (url) {
        this.discoveredZoneUrl = url.replace(/\/+$/, '');
        return this.discoveredZoneUrl;
      }
    } catch { /* 发现失败则回退默认域名（上游 SDK 行为） */ }
    this.discoveredZoneUrl = DEFAULT_ZONE_URL;
    return this.discoveredZoneUrl;
  }

  async uploadPart(url, form, partIndex, token) {
    let lastError;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_TIMES; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...commonHeaders(), Accesstoken: token },
          body: form,
        });
        return await parseJson(res, `upload part ${partIndex} 失败`);
      } catch (error) {
        lastError = error;
        if (error instanceof WopanError && error.status < 500) throw error;
        if (attempt < UPLOAD_RETRY_TIMES) await delay(300 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async uploadFile(localPath, directoryId, name) {
    await this.ensureToken();
    const buffer = fs.readFileSync(localPath);
    const fileName = name || path.basename(localPath);
    const fileSize = buffer.length;
    const fileInfo = {
      spaceType: this.spaceType,
      directoryId: String(directoryId),
      batchNo: formatBatchNo(new Date()),
      fileName,
      fileSize,
      fileType: fileType(fileName),
    };
    if (this.spaceType === '1') fileInfo.familyId = this.familyId;
    if (this.accessToken.length < 16) throw new WopanError('access token 无效');
    const fileInfoEncrypted = await encryptParam(this.accessToken, fileInfo);
    const totalPart = Math.max(1, Math.ceil(fileSize / PART_SIZE));
    const uniqueId = `${Date.now()}_${randomChars(6)}`;
    const url = `${await this.getUploadBaseUrl()}/openapi/client/upload2C`;
    let last = null;
    for (let partIndex = 1; partIndex <= totalPart; partIndex++) {
      const start = (partIndex - 1) * PART_SIZE;
      const end = Math.min(start + PART_SIZE, buffer.length);
      const part = buffer.subarray(start, end);
      const form = new FormData();
      form.set('uniqueId', uniqueId);
      form.set('accessToken', this.accessToken);
      form.set('fileName', fileName);
      form.set('psToken', 'undefined');
      form.set('fileSize', String(fileSize));
      form.set('totalPart', String(totalPart));
      form.set('channel', 'wocloud');
      form.set('directoryId', String(directoryId));
      form.set('fileInfo', fileInfoEncrypted);
      form.set('partSize', String(part.length));
      form.set('partIndex', String(partIndex));
      form.set('file', new Blob([part], { type: 'application/octet-stream' }), fileName);
      last = await this.uploadPart(url, form, partIndex, this.accessToken);
      const code = pickString(last, ['code']);
      if (code !== '0000') throw new WopanError(`upload part ${partIndex} 失败: ${JSON.stringify(last)}`);
    }
    return last;
  }

  async appQueryUser() {
    await this.ensureToken(); // 空令牌时给出明确错误，而非发出请求得到 rsp 1000 的晦涩报错
    return this.requestApiUser('AppQueryUser', { accessToken: this.accessToken });
  }

  async queryCloudUsageInfo(phone) {
    return this.requestWoHome('QueryCloudUsageInfo', { phoneNum: phone, clientId: CLIENT_ID });
  }
  async accountDetail() {
    const user = (await this.appQueryUser()) || {};
    const phone = pickString(user, ['userId', 'phone', 'userName']) || '';
    const usage = (await this.queryCloudUsageInfo(phone)) || {};
    const u = usage.usageInfo || {};
    return {
      phone,
      totalSize: Number(u.byteTotalSize || 0),
      usedSize: Number(u.byteUsedSize || 0),
      imageSize: Number(u.imageSize || 0),
      videoSize: Number(u.videoSize || 0),
      audioSize: Number(u.audioSize || 0),
      otherSize: Number(u.otherSize || 0),
      vipLevel: pickString(usage, ['vipLevel']) || '',
      expireTime: pickString(usage, ['expireTime']) || '',
    };
  }
}

// ---------------------------------------------------------------------------
// 登录：短信验证码（H5 client id/secret），照抄上游请求构造
// ---------------------------------------------------------------------------
export async function loginSendCode(phone) {
  if (!/^1\d{10}$/.test(String(phone || ''))) throw new WopanError('手机号格式不正确');
  const param = await encryptParamWithKey(LOGIN_CLIENT_SECRET, { operateType: '1', phone: String(phone) });
  const res = await fetch(`${DEFAULT_BASE_URL}/${CHANNEL_API_USER}/sendMessageCodeBase`, {
    method: 'POST',
    headers: { ...commonHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ func: 'app_send', clientId: LOGIN_CLIENT_ID, param }),
  });
  const payload = await parseJson(res, '发送短信验证码失败');
  if (payload.STATUS !== '200') throw new WopanError(`wopan status ${payload.STATUS}: ${payload.MSG || ''}`);
  const rsp = payload.RSP;
  if (rsp && rsp.RSP_CODE && rsp.RSP_CODE !== '0000') throw new WopanError(`wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ''}`);
  return { ok: true };
}

export async function loginVerify(phone, code) {
  if (!/^1\d{10}$/.test(String(phone || ''))) throw new WopanError('手机号格式不正确');
  if (!code) throw new WopanError('缺少验证码');
  const param = await encryptParamWithKey(LOGIN_CLIENT_SECRET, {
    clientSecret: LOGIN_CLIENT_SECRET,
    phone: String(phone),
    smsCode: String(code),
  });
  const header = calHeader(CHANNEL_API_USER, 'LoginByMobileV2');
  const res = await fetch(`${DEFAULT_BASE_URL}/${CHANNEL_API_USER}/dispatcher`, {
    method: 'POST',
    headers: { ...commonHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ header, body: { clientId: LOGIN_CLIENT_ID, param } }),
  });
  const payload = await parseJson(res, '登录验证失败');
  if (payload.STATUS !== '200') throw new WopanError(`wopan status ${payload.STATUS}: ${payload.MSG || ''}`);
  const rsp = payload.RSP;
  if (!rsp) throw new WopanError('登录响应缺少 RSP');
  if (rsp.RSP_CODE !== '0000') throw new WopanError(`wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ''}`);
  const data = rsp.DATA || {};
  const accessToken = pickString(data, ['accessToken', 'access_token', 'token', 'Token']) || '';
  const refreshToken = pickString(data, ['refreshToken', 'refresh_token']) || '';
  if (!accessToken) throw new WopanError('登录响应缺少 accessToken');
  const tokens = { accessToken, refreshToken, expiresAt: expiryFrom(data) };
  writeTokensFile(tokens);
  return tokens;
}

// ---------------------------------------------------------------------------
// 共享实例（同名令牌覆盖语义：登录成功写盘后，实例里的令牌由 setTokens() 覆盖，
// 不要让旧实例留着旧令牌，resetClient() 强制下次重建）
// ---------------------------------------------------------------------------
let _client = null;
function getClient() {
  if (_client) return _client;
  _client = new WopanClient(readTokensFile());
  return _client;
}

// ---------------------------------------------------------------------------
// 对外导出（参数顺序与原 module.exports 一致）
// ---------------------------------------------------------------------------
export { WopanError, PART_SIZE };

export function getToken() { return getClient().getToken(); }
export function setTokens({ accessToken, refreshToken, expiresAt } = {}) {
  return getClient().setTokens({ accessToken, refreshToken, expiresAt: expiresAt === undefined ? null : expiresAt });
}
export async function ensureToken() { return getClient().ensureToken(); }
export async function refresh() {
  const client = getClient();
  const r = await client.refreshAccessToken();
  return { accessToken: client.getToken(), refreshToken: client.refreshToken, raw: r };
}

//，文件操作 ，
export function list(parentId = '0', page = 0, pageSize = 50) { return getClient().list(parentId, page, pageSize); }
export function mkdir(parentId, name) { return getClient().mkdir(parentId, name); }
export function uploadFile(localPath, directoryId, name) { return getClient().uploadFile(localPath, directoryId, name); }
export function downloadUrl(fid, name) { return getClient().downloadUrl(fid, name); }
export function deleteFiles(dirList, fileList) { return getClient().deleteFiles(dirList, fileList); }
export function accountDetail() { return getClient().accountDetail(); }

export function resetClient() { _client = null; }
