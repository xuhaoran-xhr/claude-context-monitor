// reclaude.ts —— reclaude.ai 用量额度：登录取 rc_sid、查 usage/stats、过期自动重登。
// 全部网络请求在扩展（Node）侧发起，webview 只收算好的展示数据。
import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import * as vscode from 'vscode';

const LOGIN_URL = 'https://www.reclaude.ai/api/auth/login';
const DEVICES_URL = 'https://www.reclaude.ai/api/app/devices';
const STATS_BASE = 'https://www.reclaude.ai/api/app/usage/stats';
const REFRESH_URL = 'https://www.reclaude.ai/api/app/account/usage/refresh';

// 周额度上限（美元），百分比 = 账单周已用 / 该值。产品若调整在此改。
const WEEKLY_QUOTA_USD = 2000;

// ---------- 接口返回结构（只声明用得到的字段） ----------

interface ModelBreakdown {
  model: string;
  total_tokens: number;
  total_usd: string;
  percent: number;
}
interface TimeseriesPoint {
  ts: number;
  per_model?: Record<string, number>;
  per_model_usd?: Record<string, number>;
}
interface StatsResponse {
  overview?: {
    sessions?: number;
    messages?: number;
    total_tokens?: number;
    total_usd?: string;
    active_days?: number;
    current_streak?: number;
    favorite_model?: string;
  };
  models?: {
    timeseries?: TimeseriesPoint[];
    breakdown?: ModelBreakdown[];
  };
}

// ---------- 发给 webview 的展示数据（都是算好的字符串） ----------

export interface DeviceOption {
  id: number; // 0 = 全部设备
  label: string;
}
export interface UsageVM {
  updatedAt: string;
  resetLabel: string; // 距账单周重置，如 "3 天后重置"
  carpoolSize: number; // 拼车人数：4 或 2（决定单台上限）
  weekly: {
    percent: number; // 原始百分比（可能 >100），做进度条宽度用
    percentLabel: string; // 展示用，如 "2.6%"
    usedLabel: string; // 账单周已用，如 "$51.70"
    quotaLabel: string; // 周额度上限，如 "$2000"
  };
  devices: DeviceOption[]; // 供下拉选择（含「全部设备」）
  selectedDeviceId: number; // 当前所选，0 = 全部
  // 「全部设备」时每台设备各自的账单周花费与占比（选单台时为空）
  deviceUsage: { id: number; name: string; usd: string; percentLabel: string; barPct: number }[];
}

export type ReclaudeState =
  | { status: 'needLogin'; message?: string; email?: string }
  | { status: 'loading' }
  | { status: 'ok'; vm: UsageVM }
  | { status: 'error'; message: string };

// ---------- 错误类型 ----------

class LoginFailedError extends Error {} // 账密错误
class AuthExpiredError extends Error {} // 会话失效（需重登）

// ---------- 展示格式化 ----------

function fmtTokens(n: number | undefined): string {
  const v = typeof n === 'number' && isFinite(n) ? n : 0;
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'm';
  if (v >= 1e3) return (v / 1e3).toFixed(2) + 'k';
  return String(v);
}
function toUsd(s: string | number | undefined): number {
  if (s === undefined || s === null) return 0;
  const n = typeof s === 'string' ? parseFloat(s) : s;
  return isFinite(n) ? n : 0;
}
function fmtUsd(s: string | number | undefined, digits?: number): string {
  const n = toUsd(s);
  const d = digits !== undefined ? digits : n > 0 && n < 0.01 ? 4 : 2;
  return '$' + n.toFixed(d);
}
// 百分比显示：很小的值给更多小数，避免显示成 0
function fmtPercent(p: number): string {
  const v = isFinite(p) ? p : 0;
  if (v > 0 && v < 1) return v.toFixed(2) + '%';
  if (v < 10) return v.toFixed(1) + '%';
  return Math.round(v) + '%';
}

// 从 30 天 timeseries 里累计 ts >= sinceMs 的每日花费（取"账单周"那 7 天）
export function weekUsd(stats: StatsResponse, sinceMs: number): number {
  const ts = stats.models?.timeseries || [];
  let sum = 0;
  for (const p of ts) {
    if (typeof p.ts === 'number' && p.ts >= sinceMs) {
      const m = p.per_model_usd || {};
      for (const k of Object.keys(m)) sum += toUsd(m[k]);
    }
  }
  return sum;
}

// 账单周固定 7 天一轮：重置时间若已成过去（跨周了但还没拿到服务端新值），
// 按周期往后滚整周推算出"当前周期"的重置点。真值/未过期时原样返回。
export function nextResetMs(resetsAtMs: number, nowMs: number): number {
  if (!isFinite(resetsAtMs) || resetsAtMs <= 0) return nowMs;
  let ms = resetsAtMs;
  while (ms <= nowMs) ms += 7 * 86400000;
  return ms;
}

// 单台设备的周限制 = 总额 / 拼车人数（4人车→$500，双人车→$1000）
export function deviceQuotaFor(carpoolSize: number): number {
  const n = carpoolSize === 2 ? 2 : 4;
  return WEEKLY_QUOTA_USD / n;
}

export function buildWeeklyVM(p: {
  usedUsd: number; // 头部分子（账单周已用）
  quota: number; // 头部分母（全部=总额$2000，单台=每台上限）
  deviceQuota: number; // 每台设备行的分母
  carpoolSize: number; // 4 或 2
  devices: DeviceOption[];
  selectedDeviceId: number;
  resetsAtMs: number;
  nowMs: number;
  deviceUsage?: { id: number; name: string; usd: number }[];
}): UsageVM {
  const pct = p.quota > 0 ? (p.usedUsd / p.quota) * 100 : 0;
  const daysLeft = Math.max(0, Math.ceil((p.resetsAtMs - p.nowMs) / 86400000));
  const rows = (p.deviceUsage || [])
    .slice()
    .sort((a, b) => b.usd - a.usd)
    .map((d) => {
      const dp = p.deviceQuota > 0 ? (d.usd / p.deviceQuota) * 100 : 0;
      return {
        id: d.id,
        name: d.name,
        usd: fmtUsd(d.usd),
        percentLabel: fmtPercent(dp),
        barPct: d.usd > 0 ? Math.max(1.5, Math.min(100, dp)) : 0,
      };
    });
  return {
    updatedAt: new Date(p.nowMs).toLocaleTimeString(),
    resetLabel: daysLeft > 0 ? `${daysLeft} 天后重置` : '即将重置',
    carpoolSize: p.carpoolSize === 2 ? 2 : 4,
    weekly: {
      percent: pct,
      percentLabel: fmtPercent(pct),
      usedLabel: fmtUsd(p.usedUsd),
      quotaLabel: '$' + p.quota,
    },
    devices: [{ id: 0, label: '全部设备' }, ...p.devices],
    selectedDeviceId: p.selectedDeviceId,
    deviceUsage: rows,
  };
}

// ---------- 底层 HTTP ----------

interface HttpResult {
  status: number;
  body: string;
  setCookie: string[];
}

function httpRequest(
  method: string,
  urlStr: string,
  headers: Record<string, string>,
  body?: string
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(urlStr);
    } catch {
      return reject(new Error('URL 格式不对'));
    }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, { method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () =>
        resolve({
          status: res.statusCode || 0,
          body: data,
          setCookie: (res.headers['set-cookie'] as string[] | undefined) || [],
        })
      );
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('请求超时（15s）')));
    if (body) req.write(body);
    req.end();
  });
}

// set-cookie 数组 -> "name=value; name2=value2"（只取每条分号前的 name=value）
function joinCookies(setCookie: string[]): string {
  return setCookie
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function statsUrl(orgId: number, range: string, deviceId?: number): string {
  const u = new URL(STATS_BASE);
  u.searchParams.set('range', range);
  u.searchParams.set('org_id', String(orgId));
  // device_id 传了就按单设备过滤，不传 = 该 org 下全部设备
  if (deviceId) u.searchParams.set('device_id', String(deviceId));
  return u.toString();
}

const BROWSERISH = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) claude-context-monitor',
  Origin: 'https://www.reclaude.ai',
  Referer: 'https://www.reclaude.ai/',
};

/** POST /api/auth/login，成功返回可用于后续请求的 Cookie 串（含 rc_sid） */
async function httpLogin(email: string, password: string): Promise<string> {
  const body = JSON.stringify({ email, password });
  const res = await httpRequest(
    'POST',
    LOGIN_URL,
    { ...BROWSERISH, 'Content-Type': 'application/json' },
    body
  );
  if (res.status === 401 || res.status === 403 || res.status === 400) {
    throw new LoginFailedError('账号或密码错误');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`登录接口返回 HTTP ${res.status}`);
  }
  const cookie = joinCookies(res.setCookie);
  if (!cookie) {
    // 有些实现把 token 放在 body 而不是 Set-Cookie；这里兜底提示
    throw new Error('登录成功但未收到会话 Cookie（接口可能改用了别的鉴权方式）');
  }
  return cookie;
}

// GET 并把 401/重定向/非 JSON 都当作会话失效；解析成给定类型
async function httpGetAuthed<T>(url: string, cookie: string): Promise<T> {
  const res = await httpRequest('GET', url, { ...BROWSERISH, Cookie: cookie });
  if (res.status === 401 || res.status === 403) {
    throw new AuthExpiredError('会话失效');
  }
  if ([301, 302, 307, 308].includes(res.status)) {
    throw new AuthExpiredError('被重定向到登录页');
  }
  if (res.status !== 200) {
    throw new Error(`接口返回 HTTP ${res.status}：${preview(res.body)}`);
  }
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new AuthExpiredError('返回的不是 JSON（多半会话失效）');
  }
}

// 出错时给用户看的返回内容摘要（压平空白、截断）
function preview(s: string): string {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > 180 ? t.slice(0, 180) + '…' : t || '(空)';
}

// 尽力把返回解析成数组（直接数组 / {data|devices|results|items:[...]}）
function asArray(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['data', 'devices', 'results', 'items']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return null;
}

export interface Device {
  id: number;
  name: string;
  platform: string;
  orgId: number;
  lastUsedAt: number;
  revoked: boolean;
}

/** GET /app/devices：设备列表，每个设备带 org_id（同时是 org_id 的来源） */
async function httpDevices(cookie: string): Promise<Device[]> {
  const res = await httpRequest('GET', DEVICES_URL, { ...BROWSERISH, Cookie: cookie });
  if (res.status === 401 || res.status === 403) {
    throw new AuthExpiredError('会话失效');
  }
  if ([301, 302, 307, 308].includes(res.status)) {
    throw new AuthExpiredError('被重定向到登录页');
  }
  if (res.status !== 200) {
    throw new Error(`设备接口返回 HTTP ${res.status}：${preview(res.body)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    throw new AuthExpiredError('设备接口返回的不是 JSON（多半会话失效）');
  }
  const arr = asArray(data);
  if (!arr) {
    throw new Error(`设备接口返回不是数组。实际返回：${preview(res.body)}`);
  }
  return mapDevices(arr);
}

// 把原始设备数组映射成内部 Device[]（纯函数，可单测）
export function mapDevices(arr: unknown[]): Device[] {
  return arr
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object' && typeof (d as Record<string, unknown>).id === 'number')
    .map((d) => ({
      id: d.id as number,
      name: typeof d.name === 'string' ? (d.name as string) : `设备 ${d.id}`,
      platform: typeof d.client_platform === 'string' ? (d.client_platform as string) : '',
      orgId: typeof d.org_id === 'number' ? (d.org_id as number) : 0,
      lastUsedAt: typeof d.last_used_at === 'number' ? (d.last_used_at as number) : 0,
      revoked: d.revoked_at != null,
    }));
}

// 未吊销的设备，按最近使用降序，做成下拉项
export function deviceOptions(devices: Device[]): DeviceOption[] {
  return devices
    .filter((d) => !d.revoked)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .map((d) => ({
      id: d.id,
      label: `${d.name.replace(/^reclaude on /, '').trim() || `设备 ${d.id}`} · #${d.id}`,
    }));
}

// org_id：优先所选设备的 org，否则取任一有 org 的设备
export function orgIdFromDevices(devices: Device[], selectedId: number): number {
  if (selectedId) {
    const sel = devices.find((d) => d.id === selectedId);
    if (sel && sel.orgId) return sel.orgId;
  }
  const withOrg = devices.find((d) => d.orgId);
  return withOrg ? withOrg.orgId : 0;
}

/** GET usage/stats（device_id 不传 = 全部设备） */
async function httpStats(
  cookie: string,
  orgId: number,
  range: string,
  deviceId?: number
): Promise<StatsResponse> {
  return httpGetAuthed<StatsResponse>(statsUrl(orgId, range, deviceId), cookie);
}

/** POST usage/refresh，取账单周重置时间 seven_day.resets_at（毫秒） */
async function httpResetsAt(cookie: string, orgId: number): Promise<number> {
  const url = `${REFRESH_URL}?org_id=${encodeURIComponent(String(orgId))}`;
  const res = await httpRequest(
    'POST',
    url,
    { ...BROWSERISH, Cookie: cookie, 'Content-Type': 'application/json' },
    '{}'
  );
  if (res.status === 401 || res.status === 403) throw new AuthExpiredError('会话失效');
  if ([301, 302, 307, 308].includes(res.status)) throw new AuthExpiredError('被重定向到登录页');
  if (res.status !== 200) throw new Error(`用量刷新接口返回 HTTP ${res.status}：${preview(res.body)}`);
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    throw new AuthExpiredError('用量刷新接口返回的不是 JSON（多半会话失效）');
  }
  const snap = (data as Record<string, unknown>)?.usage_snapshot as
    | Record<string, unknown>
    | undefined;
  const sevenDay = snap?.seven_day as Record<string, unknown> | undefined;
  const iso = typeof sevenDay?.resets_at === 'string' ? (sevenDay.resets_at as string) : '';
  const ms = iso ? Date.parse(iso) : NaN;
  if (!isFinite(ms)) throw new Error('用量刷新接口里没有 seven_day.resets_at');
  return ms;
}

// ---------- 会话管理器：给 extension.ts 用 ----------

export type Range = '1d' | '7d' | '30d';

const K_EMAIL = 'reclaude.email';
const K_PASSWORD = 'reclaude.password';
const K_COOKIE = 'reclaude.cookie';
const K_DEVICE_ID = 'reclaude.deviceId';
const K_CARPOOL = 'reclaude.carpoolSize';
const K_RESETS = 'reclaude.resetsAt'; // 上次拿到的账单周重置时间（毫秒），持久化以免首刷抖动退回滚动窗口

export class ReclaudeSession {
  private cookie = '';
  private devices: Device[] = [];
  private devicesLoaded = false;
  private resetsAtMs = 0; // 账单周重置时间缓存（0 = 未载入）
  private carpool = 0; // 0 = 未载入；4 或 2
  private selectedDeviceId = -1; // -1 = 未从存储载入（默认 0=全部，选过则记住）

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly storage: vscode.Memento
  ) {}

  private selDeviceId(): number {
    if (this.selectedDeviceId < 0) {
      this.selectedDeviceId = this.storage.get<number>(K_DEVICE_ID, 0);
    }
    return this.selectedDeviceId;
  }
  /** 切换设备下拉：0 = 全部设备 */
  async setDevice(deviceId: number): Promise<ReclaudeState> {
    this.selectedDeviceId = deviceId > 0 ? deviceId : 0;
    await this.storage.update(K_DEVICE_ID, this.selectedDeviceId);
    return this.refresh();
  }

  private carpoolSize(): number {
    if (!this.carpool) this.carpool = this.storage.get<number>(K_CARPOOL, 4) || 4;
    return this.carpool === 2 ? 2 : 4;
  }
  /** 切换拼车类型：4（4人车，单台$500）/ 2（双人车，单台$1000） */
  async setCarpool(size: number): Promise<ReclaudeState> {
    this.carpool = size === 2 ? 2 : 4;
    await this.storage.update(K_CARPOOL, this.carpool);
    return this.refresh();
  }

  private async loadCookie(): Promise<string> {
    if (this.cookie) return this.cookie;
    this.cookie = (await this.secrets.get(K_COOKIE)) || '';
    return this.cookie;
  }
  private async saveCookie(c: string): Promise<void> {
    this.cookie = c;
    await this.secrets.store(K_COOKIE, c);
  }
  private async clearCookie(): Promise<void> {
    this.cookie = '';
    await this.secrets.delete(K_COOKIE);
  }

  // 设备列表（同时是 org_id 来源）：本会话内缓存一次
  private async ensureDevices(cookie: string): Promise<Device[]> {
    if (this.devicesLoaded) return this.devices;
    this.devices = await httpDevices(cookie);
    this.devicesLoaded = true;
    return this.devices;
  }

  // 载入账单周重置时间：内存缓存优先，回退到持久化的上次真值
  private loadResetsAt(): number {
    if (!this.resetsAtMs) this.resetsAtMs = this.storage.get<number>(K_RESETS, 0) || 0;
    return this.resetsAtMs;
  }
  private async saveResetsAt(ms: number): Promise<void> {
    this.resetsAtMs = ms;
    await this.storage.update(K_RESETS, ms);
  }

  // 账单周重置时间（seven_day.resets_at）：持久化缓存，过了重置点才重取。
  // 关键：重置点是"未来时刻"，只要 now < 它就说明账单周没翻篇，直接用缓存；一旦 now 追上它，
  // 说明已跨周，重取拿到新窗口（修跨周不清零）。拿不到真值时优先沿用上次持久化的真值，
  // 绝不退回"从现在滚动 7 天"——那是 0.9.0 已废弃的口径，会把上一周花费算进来、并造成首刷跳变。
  private async ensureResetsAt(cookie: string, orgId: number): Promise<number> {
    const cached = this.loadResetsAt();
    if (cached && Date.now() < cached) return cached; // 重置点未到 → 用缓存，不打刷新接口
    try {
      const ms = await httpResetsAt(cookie, orgId);
      await this.saveResetsAt(ms); // 持久化真值，跨会话/跨首刷都稳定
      return ms;
    } catch (e) {
      if (e instanceof AuthExpiredError) throw e;
      // 有上次真值就沿用（哪怕已过期——使用点 nextResetMs 会滚到当前周期，且不持久化推算值，
      // 下次轮询仍会重试真值）；实在从没拿到过才最后降级成"最近 7 天"
      return cached || Date.now();
    }
  }

  // 用一个有效 cookie：取设备/重置时间 → 拉 30 天、截账单周那 7 天 → 组装 ok
  private async fetchOk(cookie: string): Promise<ReclaudeState> {
    const devices = await this.ensureDevices(cookie);
    const options = deviceOptions(devices);
    let sel = this.selDeviceId();
    // 所选设备已被吊销/删除 → 回退到「全部」
    if (sel && !options.some((o) => o.id === sel)) {
      sel = 0;
      this.selectedDeviceId = 0;
      await this.storage.update(K_DEVICE_ID, 0);
    }
    const orgId = orgIdFromDevices(devices, sel);
    if (!orgId) {
      throw new Error('账号下没有可用设备，拿不到 org_id');
    }

    const now = Date.now();
    // 统一在使用点滚周期：拿到的重置点若已成过去（服务端快照滞后 / 重取失败沿用旧真值），
    // 按 7 天一轮推算到当前周期，保证窗口只含本账单周、"N 天后重置"不卡死
    const resetsAtMs = nextResetMs(await this.ensureResetsAt(cookie, orgId), now);
    const sinceMs = resetsAtMs - 7 * 86400000; // 账单周起点
    const size = this.carpoolSize();
    const deviceQuota = deviceQuotaFor(size); // 单台上限：$500 / $1000

    // 选了具体某台：分母用"单台上限"
    if (sel) {
      const stats = await httpStats(cookie, orgId, '30d', sel);
      return {
        status: 'ok',
        vm: buildWeeklyVM({
          usedUsd: weekUsd(stats, sinceMs),
          quota: deviceQuota,
          deviceQuota,
          carpoolSize: size,
          devices: options,
          selectedDeviceId: sel,
          resetsAtMs,
          nowMs: now,
        }),
      };
    }

    // 「全部设备」：头部按总额 $2000，每台按单台上限
    const active = devices
      .filter((d) => !d.revoked)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const labelOf = (id: number): string =>
      options.find((o) => o.id === id)?.label || `#${id}`;
    const [aggStats, perDevice] = await Promise.all([
      httpStats(cookie, orgId, '30d'), // 不 catch：会话失效可冒泡触发重登
      Promise.all(
        active.map((d) =>
          httpStats(cookie, d.orgId || orgId, '30d', d.id)
            .then((s) => ({ id: d.id, name: labelOf(d.id), usd: weekUsd(s, sinceMs) }))
            .catch(() => ({ id: d.id, name: labelOf(d.id), usd: 0 }))
        )
      ),
    ]);
    return {
      status: 'ok',
      vm: buildWeeklyVM({
        usedUsd: weekUsd(aggStats, sinceMs),
        quota: WEEKLY_QUOTA_USD,
        deviceQuota,
        carpoolSize: size,
        devices: options,
        selectedDeviceId: 0,
        resetsAtMs,
        nowMs: now,
        deviceUsage: perDevice,
      }),
    };
  }

  /** 打开面板/切到额度 tab 时调：有凭据就取数据，否则要求登录 */
  async getState(): Promise<ReclaudeState> {
    const email = (await this.secrets.get(K_EMAIL)) || '';
    const password = (await this.secrets.get(K_PASSWORD)) || '';
    const cookie = await this.loadCookie();
    if (!cookie && !(email && password)) {
      return { status: 'needLogin', email };
    }
    return this.refresh();
  }

  /** 首次登录：只需邮箱+密码；org_id / device_id 登录后自动解决 */
  async login(email: string, password: string): Promise<ReclaudeState> {
    email = (email || '').trim();
    if (!email || !password) {
      return { status: 'needLogin', message: '邮箱和密码都要填', email };
    }
    let cookie: string;
    try {
      cookie = await httpLogin(email, password);
    } catch (e) {
      const msg =
        e instanceof LoginFailedError
          ? '账号或密码错误'
          : e instanceof Error
          ? e.message
          : String(e);
      return { status: 'needLogin', message: msg, email };
    }
    await this.secrets.store(K_EMAIL, email);
    await this.secrets.store(K_PASSWORD, password);
    await this.saveCookie(cookie);
    return this.refresh();
  }

  /** 用当前 cookie 取 7 天用量；失效则用存好的账密自动重登一次再重试 */
  async refresh(): Promise<ReclaudeState> {
    const email = (await this.secrets.get(K_EMAIL)) || '';
    const password = (await this.secrets.get(K_PASSWORD)) || '';
    let cookie = await this.loadCookie();

    // 没 cookie 但有账密 → 先登一次
    if (!cookie) {
      if (email && password) {
        try {
          cookie = await httpLogin(email, password);
          await this.saveCookie(cookie);
        } catch (e) {
          return this.loginErrToState(e, email);
        }
      } else {
        return { status: 'needLogin', email };
      }
    }

    try {
      return await this.fetchOk(cookie);
    } catch (e) {
      if (!(e instanceof AuthExpiredError)) {
        return { status: 'error', message: e instanceof Error ? e.message : String(e) };
      }
      // 会话失效：能重登就重登重试，否则要求登录
      if (!(email && password)) {
        await this.clearCookie();
        return { status: 'needLogin', message: '会话已失效，请重新登录', email };
      }
      try {
        cookie = await httpLogin(email, password);
        await this.saveCookie(cookie);
        return await this.fetchOk(cookie);
      } catch (e2) {
        return this.loginErrToState(e2, email);
      }
    }
  }

  async logout(): Promise<ReclaudeState> {
    await this.clearCookie();
    await this.secrets.delete(K_EMAIL);
    await this.secrets.delete(K_PASSWORD);
    this.devices = [];
    this.devicesLoaded = false;
    this.resetsAtMs = 0;
    this.selectedDeviceId = 0;
    await this.storage.update(K_DEVICE_ID, undefined);
    await this.storage.update(K_RESETS, undefined);
    return { status: 'needLogin' };
  }

  private loginErrToState(e: unknown, email: string): ReclaudeState {
    if (e instanceof LoginFailedError) {
      return {
        status: 'needLogin',
        message: '会话失效且自动重登失败：账号或密码不对了，请重新登录',
        email,
      };
    }
    return { status: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}
