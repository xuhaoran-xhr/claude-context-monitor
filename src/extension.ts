import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  defaultContextLimitForModelFamily,
  modelFamilyFromModel,
  prettyModel,
} from './modelMeta';
import { PlanProgress, extractPlanFromContent } from './planProgress';
import { TodoProgress, extractTodoProgressFromContent } from './todoProgress';
import { ReclaudeSession, ReclaudeState } from './reclaude';

let statusBarItem: vscode.StatusBarItem;
let reclaudeSession: ReclaudeSession | undefined; // reclaude.ai 额度会话（登录态 + 拉取）
let watcher: fs.FSWatcher | undefined;
let pollTimer: NodeJS.Timeout | undefined;
let watchDebounce: NodeJS.Timeout | undefined; // fs.watch 高频回调防抖
let watchedDir: string | undefined; // 当前监听的 projects 子目录
let panelProvider: PanelProvider | undefined; // 会话面板（活动栏 + 资源管理器兜底）
let translationWatcher: fs.FSWatcher | undefined; // 监听 skill-translations.json 变化
let translationDebounce: NodeJS.Timeout | undefined; // 翻译文件变化防抖
// transcript 解析结果缓存：key=文件路径，按 mtimeMs 失效。多数 refresh 时文件未变，直接命中缓存，避免重复全量解析大文件。
const parseCache = new Map<string, { mtimeMs: number; result: ParsedTranscript | undefined }>();
// 持久化状态（globalState 镜像，activate 时载入）。
let archivedSessions: Set<string> = new Set(); // 已归档的完整 sessionId
let limitOverrides: Record<string, number> = {}; // 每会话上下文上限覆盖：fullSid -> 200000|1000000
let storage: vscode.Memento | undefined; // context.globalState
let skillNotes: Record<string, string> = {}; // skill 名称 -> 用户备注
let pinnedSkills: Set<string> = new Set(); // 已置顶的 skill 名称
let customTags: string[] = []; // 用户自建标签（有序）
let tagMembers: Record<string, string[]> = {}; // 标签名 -> 该标签包含的 skill 名称数组
let customMembers: string[] = []; // 手动纳入内置「自定义」分类的 skill（通常是官方/第三方来源）

interface Usage {
  model: string;
  pct: number;
  tokens: number;
  limit: number;
  cwd: string;
  ts: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  // 同一工作目录下的所有活跃会话（含本身），按最近活跃排序。用于状态栏标注会话数与悬停明细。
  siblings: SessionBrief[];
}

// 同目录其它会话的简要占用，供多会话场景展示。
interface SessionBrief {
  sid: string; // sessionId 短码（前 8 位），仅显示用
  fullSid: string; // 完整 sessionId，归档/上限覆盖的键
  title: string; // 会话标题（Claude 生成的 ai-title），无则空串
  model: string;
  pct: number;
  tokens: number;
  limit: number;
  ts: number;
  archived: boolean; // 是否已归档
  overLimit: boolean; // 占用是否已超上限
  thinking: boolean; // 最近回复是否用了思考
  awaiting: boolean; // 是否正等待用户回答 AskUserQuestion
  todo?: TodoProgress; // 最近一次 TodoWrite 进度
  plan?: PlanProgress; // 最近一次 ExitPlanMode 计划
}

// Skill 元数据结构
interface SkillMeta {
  name: string;
  description: string;
  isOfficial: boolean; // 是否来自插件目录（官方或第三方，非用户自定义）
  source: SkillSource; // 来源分类：用户自定义 / 官方 / 第三方
  path: string; // 文件路径
  userNote?: string; // 用户自定义备注
  pinned?: boolean; // 是否置顶
  translation?: string; // 中文翻译（来自 skill-translations.json，若有）
}

// skill 来源分类：user=用户/项目自定义，official=Anthropic 官方 marketplace，thirdparty=第三方 marketplace
type SkillSource = 'user' | 'official' | 'thirdparty';

function claudeDir(): string {
  return path.join(os.homedir(), '.claude');
}

// VSCode 工作目录 -> Claude projects 编码目录名：每个非字母数字字符 -> "-"，大小写保留。
// 例：d:\workSpace\gitlab\kyx-cloud -> d--workSpace-gitlab-kyx-cloud
function encodeProjectDir(p: string): string {
  return String(p).replace(/[^a-zA-Z0-9]/g, '-');
}

// 定位某工作目录对应的 projects 子目录。Windows 文件系统大小写不敏感，
// 精确编码命中即可；不命中时大小写不敏感扫描兜底（应对盘符大小写差异）。
function findProjectDir(wsDir: string): string | undefined {
  const projectsRoot = path.join(claudeDir(), 'projects');
  const enc = encodeProjectDir(wsDir);
  const exact = path.join(projectsRoot, enc);
  if (fs.existsSync(exact)) {
    return exact;
  }
  try {
    const entries = fs.readdirSync(projectsRoot);
    const hit = entries.find((e) => e.toLowerCase() === enc.toLowerCase());
    if (hit) {
      return path.join(projectsRoot, hit);
    }
  } catch (_e) {
    /* projects 根目录不存在 */
  }
  return undefined;
}

// 找目录下最新修改的 jsonl 文件。
function latestJsonl(dir: string): string | undefined {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const fp = path.join(dir, f);
        return { fp, m: fs.statSync(fp).mtimeMs };
      })
      .sort((a, b) => b.m - a.m);
    return files.length ? files[0].fp : undefined;
  } catch (_e) {
    return undefined;
  }
}

// 路径规范化用于比较：小写 + 统一正斜杠 + 去尾斜杠。
function normPath(p: string): string {
  return String(p || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

// 用 ~/.claude/sessions/<pid>.json 列出当前工作目录下所有活跃会话的 transcript。
// 每个运行中的 Claude 进程写一个文件，含 cwd + sessionId。按 sessionId 去重
// （同一会话可能有主进程+子进程多个 pid，都指向同一 jsonl），按 transcript mtime 降序。
function listSessionTranscripts(
  wsDir: string,
  projectDir: string
): { sid: string; fp: string; m: number }[] {
  const sessionsDir = path.join(claudeDir(), 'sessions');
  const target = normPath(wsDir);
  const bySid = new Map<string, { sid: string; fp: string; m: number }>();
  let files: string[];
  try {
    files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  } catch (_e) {
    return [];
  }
  for (const f of files) {
    let info: { cwd?: string; sessionId?: string };
    try {
      info = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), { encoding: 'utf8' }));
    } catch (_e) {
      continue;
    }
    if (!info.sessionId || normPath(info.cwd || '') !== target) {
      continue;
    }
    if (bySid.has(info.sessionId)) {
      continue; // 同会话多 pid，已记录
    }
    const fp = path.join(projectDir, info.sessionId + '.jsonl');
    let m: number;
    try {
      m = fs.statSync(fp).mtimeMs;
    } catch (_e) {
      continue; // transcript 还没生成
    }
    bySid.set(info.sessionId, { sid: info.sessionId, fp, m });
  }
  return [...bySid.values()].sort((a, b) => b.m - a.m);
}

// 解析单个 transcript：扫全文件，返回最后一条 usage 的原始明细（不含 limit/pct）。
// limit/pct 由 effectiveLimit 下游计算——因为它依赖每会话覆盖配置，不能随解析结果缓存。
interface ParsedTranscript {
  model: string;
  modelFamily: string; // opus / sonnet / haiku / fable / ''（用于默认上限）
  title: string;
  tokens: number;
  maxInput: number; // 全程见过的最大输入（判物理 1M）
  saw1m: boolean; // 出现过含 1m 的 model 名
  cwd: string;
  ts: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  thinking: boolean; // 最近一条回复是否含思考块
  awaiting: boolean; // 是否正卡在 AskUserQuestion，等待用户回答
  todo?: TodoProgress; // 最近一次 TodoWrite 进度
  plan?: PlanProgress; // 最近一次 ExitPlanMode 计划
}
function parseTranscript(file: string, fallbackCwd: string): ParsedTranscript | undefined {
  // 先看 mtime：文件未变则复用上次解析结果，跳过读文件 + 逐行 JSON.parse（大文件单次可达数十 ms）。
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (_e) {
    parseCache.delete(file);
    return undefined;
  }
  const cached = parseCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.result;
  }

  let lines: string[];
  let mtime: number;
  try {
    lines = fs.readFileSync(file, { encoding: 'utf8' }).trim().split('\n');
    mtime = Math.floor(mtimeMs / 1000);
  } catch (_e) {
    return undefined;
  }
  let maxInput = 0;
  let lastTokens = -1;
  let lastModel = 'Claude';
  let lastCwd = fallbackCwd;
  let saw1mModel = false;
  let lastTitle = '';
  let lastInput = 0;
  let lastCacheRead = 0;
  let lastCacheCreation = 0;
  let lastOutput = 0;
  let lastThinking = false;
  let lastTodo: TodoProgress | undefined;
  let lastPlan: PlanProgress | undefined;
  // AskUserQuestion 等待检测：分别记录最后一次"提问"(assistant 调 AskUserQuestion 工具)、
  // 最后一次"工具结果"(用户回答会写成 tool_result)、最后一次"用户文本输入"的行号。
  // 提问行号比另两者都新 → 该问题尚未被回答、也未被文本打断，会话正卡在等用户选择。
  let lastAskIdx = -1;
  let lastToolResultIdx = -1;
  let lastRealUserIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    let o: {
      type?: string;
      aiTitle?: string;
      message?: {
        usage?: {
          input_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
          output_tokens?: number;
        };
        model?: string;
        role?: string;
        content?: string | Array<{ type?: string; name?: string }>;
      };
      cwd?: string;
    };
    try {
      o = JSON.parse(lines[i]);
    } catch (_e) {
      continue;
    }
    // 会话标题（Claude 生成的 ai-title 行），取最后一个。
    if (o.type === 'ai-title' && o.aiTitle) {
      lastTitle = o.aiTitle;
      continue;
    }
    const msg = o.message;
    // 思考检测按"真实用户轮"分界：一次回复被拆成多条带 usage 的 assistant 消息
    // （thinking / text / tool_use 各一行），思考块在最前。tool_result 虽 role=user 但不含 text，
    // 不算新一轮。遇到真实用户输入则重置，本轮任一 assistant 消息含 thinking 即标记。
    if (msg && msg.role === 'user') {
      const realUser =
        typeof msg.content === 'string' ||
        (Array.isArray(msg.content) && msg.content.some((c) => c && c.type === 'text'));
      if (realUser) {
        lastThinking = false;
        lastRealUserIdx = i;
      }
    } else if (
      msg &&
      msg.role === 'assistant' &&
      Array.isArray(msg.content) &&
      msg.content.some((c) => c && c.type === 'thinking')
    ) {
      lastThinking = true;
    }
    // 扫 content 块：assistant 调 AskUserQuestion(tool_use)记为"提问"，用户回答写成 tool_result 记为"已应答"。
    // 这两类块所在消息可能不带 usage，必须在下面的 usage 过滤(continue)之前处理。
    if (msg && Array.isArray(msg.content)) {
      const todo = extractTodoProgressFromContent(msg.content);
      if (todo) {
        lastTodo = todo;
      }
      const plan = extractPlanFromContent(msg.content);
      if (plan) {
        lastPlan = { ...plan, source: { file, line: i + 1 } };
      }
      for (const c of msg.content) {
        if (!c) {
          continue;
        }
        if (c.type === 'tool_use' && c.name === 'AskUserQuestion') {
          lastAskIdx = i;
        } else if (c.type === 'tool_result') {
          lastToolResultIdx = i;
        }
      }
    }
    const u = o.message && o.message.usage;
    if (!u) {
      continue;
    }
    // 占用 = 送入模型的总输入（input + cache 读/写），不含本次 output。与官方 used_percentage 同口径。
    const tokens =
      (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (tokens > maxInput) {
      maxInput = tokens;
    }
    lastTokens = tokens;
    lastModel = o.message!.model || lastModel;
    if (o.message!.model && /1m/i.test(o.message!.model)) {
      saw1mModel = true; // model 名带 1m 标记（如 claude-opus-4-8-beta-1m）→ 该会话以 1M 启动
    }
    lastCwd = o.cwd || lastCwd;
    lastInput = u.input_tokens || 0;
    lastCacheRead = u.cache_read_input_tokens || 0;
    lastCacheCreation = u.cache_creation_input_tokens || 0;
    lastOutput = u.output_tokens || 0;
  }
  if (lastTokens < 0) {
    parseCache.set(file, { mtimeMs, result: undefined });
    return undefined;
  }
  // 提问行比"最近一次工具结果"和"最近一次用户文本输入"都新，说明问题还悬着 → 正在等待用户回答。
  const awaiting =
    lastAskIdx >= 0 && lastAskIdx > lastToolResultIdx && lastAskIdx > lastRealUserIdx;
  const result: ParsedTranscript = {
    model: lastModel,
    modelFamily: modelFamilyFromModel(lastModel),
    title: lastTitle,
    tokens: lastTokens,
    maxInput,
    saw1m: saw1mModel,
    cwd: lastCwd,
    ts: mtime,
    inputTokens: lastInput,
    cacheReadTokens: lastCacheRead,
    cacheCreationTokens: lastCacheCreation,
    outputTokens: lastOutput,
    thinking: lastThinking,
    awaiting,
    todo: lastTodo,
    plan: lastPlan,
  };
  parseCache.set(file, { mtimeMs, result });
  return result;
}

// 计算会话的有效 context 上限，优先级从高到低：
//  1. 每会话覆盖（webview 下拉，存 globalState）
//  2. 全局配置 contextWindowSize（>0）
//  3. 物理证据：出现过 1m 标记，或见过 >200k 输入 → 1M
//  4. 模型族默认：Opus/Fable → 1M，Sonnet/Haiku → 200k
//  5. 兜底 200k
function effectiveLimit(raw: ParsedTranscript, fullSid: string): number {
  const ov = limitOverrides[fullSid];
  if (ov === 200000 || ov === 1000000) {
    return ov;
  }
  const cfg = vscode.workspace
    .getConfiguration('claudeContextMonitor')
    .get<number>('contextWindowSize', 0);
  if (cfg && cfg > 0) {
    return cfg;
  }
  if (raw.saw1m || raw.maxInput > 200000) {
    return 1000000;
  }
  return defaultContextLimitForModelFamily(raw.modelFamily);
}

// 算当前工作目录的上下文占用。多会话时主显示"最近活跃"的会话，并带上同目录其它会话的简要信息。
function readUsage(wsDir: string): Usage | undefined {
  const dir = findProjectDir(wsDir);
  if (!dir) {
    return undefined;
  }

  // 优先用 sessions/ 列出该目录所有活跃会话（按最近活跃排序）。
  const sessionFiles = listSessionTranscripts(wsDir, dir);

  let entries: { fullSid: string; fp: string }[];
  if (sessionFiles.length > 0) {
    entries = sessionFiles.map((s) => ({ fullSid: s.sid, fp: s.fp }));
  } else {
    // 回退：sessions/ 没命中时用目录里 mtime 最新的 jsonl（无法列出兄弟会话）。
    const fb = latestJsonl(dir);
    if (!fb) {
      return undefined;
    }
    entries = [{ fullSid: path.basename(fb, '.jsonl'), fp: fb }];
  }

  // 解析每个会话，算各自的有效上限与占用，标注归档/超限。
  const siblings: SessionBrief[] = [];
  const rawBySid = new Map<string, ParsedTranscript>();
  for (const e of entries) {
    const p = parseTranscript(e.fp, wsDir);
    if (!p) {
      continue;
    }
    rawBySid.set(e.fullSid, p);
    const limit = effectiveLimit(p, e.fullSid);
    siblings.push({
      sid: e.fullSid.slice(0, 8),
      fullSid: e.fullSid,
      title: p.title,
      model: p.model,
      pct: Math.round((p.tokens / limit) * 100),
      tokens: p.tokens,
      limit,
      ts: p.ts,
      archived: archivedSessions.has(e.fullSid),
      overLimit: p.tokens >= limit,
      thinking: p.thinking,
      awaiting: p.awaiting,
      todo: p.todo,
      plan: p.plan,
    });
  }
  if (siblings.length === 0) {
    return undefined;
  }

  // 状态栏主会话 = 首个未归档会话（已归档的不在状态栏显示，仅留在面板归档区）；全归档则取第一个。
  const mainBrief = siblings.find((s) => !s.archived) || siblings[0];
  const main = rawBySid.get(mainBrief.fullSid)!;

  return {
    model: main.model,
    tokens: mainBrief.tokens,
    limit: mainBrief.limit,
    pct: mainBrief.pct,
    cwd: main.cwd,
    ts: main.ts,
    inputTokens: main.inputTokens,
    cacheReadTokens: main.cacheReadTokens,
    cacheCreationTokens: main.cacheCreationTokens,
    outputTokens: main.outputTokens,
    siblings,
  };
}

function currentWorkspaceCwd(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return undefined;
}

// Opus 4.8 -> O4.8
function compactModel(pretty: string): string {
  const m = pretty.match(/^([A-Za-z])[A-Za-z]*\s+(.+)$/);
  return m ? m[1].toUpperCase() + m[2].replace(/\s+/g, '') : pretty;
}

// token 数简洁化：1234 -> 1.2k，162447 -> 162k，1000000 -> 1.0M
function formatTokens(n: number): string {
  if (n >= 1000000) {
    return (n / 1000000).toFixed(1) + 'M';
  }
  if (n >= 1000) {
    return Math.round(n / 1000) + 'k';
  }
  return String(n);
}

// 截断过长文本，超出加省略号。
function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function render(data: Usage | undefined): void {
  if (!data) {
    statusBarItem.text = '$(dashboard) Claude --';
    statusBarItem.tooltip =
      '未找到当前工作目录的 Claude 会话记录。请在此目录用 Claude 对话一次后再看。';
    statusBarItem.color = undefined;
    statusBarItem.show();
    return;
  }

  const pct = data.pct;
  // 用 VSCode 原生 codicon：仪表盘(正常) / 警告 / 火焰(危险) / 错误(超限)，随阈值变化。
  let icon = '$(dashboard)';
  let color: string | undefined;
  if (pct >= 100) {
    icon = '$(error)';
    color = '#ff5555';
  } else if (pct >= 90) {
    icon = '$(flame)';
    color = '#ff5555';
  } else if (pct >= 70) {
    icon = '$(warning)';
    color = '#e6b450';
  }

  const pretty = prettyModel(data.model);
  const mode = vscode.workspace
    .getConfiguration('claudeContextMonitor')
    .get<string>('displayMode', 'full');

  // 上下文大小：已用/上限，如 162k/1M
  const size = `${formatTokens(data.tokens)}/${formatTokens(data.limit)}`;
  // 同目录多会话标注（不计已归档），如 ·3会话
  const activeCount = data.siblings.filter((s) => !s.archived).length;
  const multi = activeCount > 1 ? ` ·${activeCount}会话` : '';

  let text: string;
  if (mode === 'percent') {
    text = `${icon} ${pct}% (${size})${multi}`;
  } else if (mode === 'compact') {
    text = `${icon} ${compactModel(pretty)} | ${pct}% ${size}${multi}`;
  } else {
    text = `${icon} ${pretty} | ${pct}% (${size})${multi}`;
  }

  statusBarItem.text = text;
  statusBarItem.color = color;

  const updated = new Date(data.ts * 1000).toLocaleTimeString();
  const active = data.siblings.filter((s) => !s.archived);
  const main0 = active.find((s) => s.tokens === data.tokens && s.limit === data.limit) || active[0];
  // 会话标识：有标题用标题，否则回退 sessionId 短码，保证总能看到当前是哪个会话。
  const sessionLabel = main0 ? main0.title || `\`${main0.sid}\` (未命名)` : '';
  let tip = '';
  if (sessionLabel) {
    tip += `**会话**: ${sessionLabel}\n\n`;
  }
  const overTag = pct >= 100 ? '  ⚠️ 已超出上下文' : '';
  tip +=
    `**模型**: ${pretty} (\`${data.model}\`)\n\n` +
    `**上下文占用**: ${pct}%${overTag}  (${data.tokens.toLocaleString()} / ${data.limit.toLocaleString()} tokens)\n\n` +
    `**工作目录**: ${data.cwd}\n\n` +
    `**更新时间**: ${updated}`;
  const archivedCount = data.siblings.length - active.length;
  if (active.length > 1) {
    // 多会话：列出每个活跃会话的占用（● 为当前状态栏显示的会话）。
    tip += `\n\n---\n\n**该目录 ${active.length} 个活跃会话**（● 为当前显示）：\n\n`;
    // 列对齐：会话左对齐、模型居中、占用右对齐，数字更整齐。
    tip += '| 会话 | 模型 | 占用 |\n|:---|:--:|---:|\n';
    active.forEach((s) => {
      const mark = s === main0 ? ' ●' : '';
      // 有标题显示标题（超长截断），无标题回退 sid 短码。
      const name = s.title ? truncate(s.title, 22) : `\`${s.sid}\``;
      const over = s.overLimit ? ' ⚠️' : '';
      tip +=
        `| ${name}${mark} | ${prettyModel(s.model)} | ` +
        `${s.pct}%${over} (${formatTokens(s.tokens)}/${formatTokens(s.limit)}) |\n`;
    });
  }
  if (archivedCount > 0) {
    tip += `\n\n_另有 ${archivedCount} 个已归档会话（见面板）_`;
  }
  const md = new vscode.MarkdownString(tip);
  md.supportThemeIcons = true;
  statusBarItem.tooltip = md;
  statusBarItem.show();
}

function refresh(): void {
  const cwd = currentWorkspaceCwd();
  const data = cwd ? readUsage(cwd) : undefined;
  render(data);
  if (panelProvider) {
    panelProvider.update(data, cwd);
  }
}

// 持久化归档集合 / 上限覆盖到 globalState。
function persistArchived(): void {
  storage?.update('archivedSessions', [...archivedSessions]);
}
function persistOverrides(): void {
  storage?.update('limitOverrides', limitOverrides);
}
function persistSkillNotes(): void {
  storage?.update('skillNotes', skillNotes);
}
function persistPinnedSkills(): void {
  storage?.update('pinnedSkills', [...pinnedSkills]);
}
function persistCustomTags(): void {
  storage?.update('customTags', customTags);
  storage?.update('tagMembers', tagMembers);
  storage?.update('customMembers', customMembers);
}

// 剥离会话记录里常见的系统注入噪声（hook/提醒块），导出对话时不需要。
function stripNoise(s: string): string {
  return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

// 解析 skill frontmatter，提取 name 和 description
function parseSkillMeta(content: string): { name: string; description: string } | undefined {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) {
    return undefined;
  }
  const frontmatter = match[1];
  const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  if (!nameMatch || !descMatch) {
    return undefined;
  }
  return {
    name: nameMatch[1].trim(),
    description: descMatch[1].trim(),
  };
}

// 读取 known_marketplaces.json，返回 marketplace 目录名 -> 仓库 owner（小写）。
// 用于区分官方（owner=anthropics）与第三方 marketplace。
function readMarketplaceOwners(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const file = path.join(claudeDir(), 'plugins', 'known_marketplaces.json');
    const obj = JSON.parse(fs.readFileSync(file, { encoding: 'utf8' }));
    if (obj && typeof obj === 'object') {
      for (const name of Object.keys(obj)) {
        const repo = obj[name] && obj[name].source && obj[name].source.repo;
        if (typeof repo === 'string' && repo.includes('/')) {
          out[name] = repo.split('/')[0].toLowerCase();
        }
      }
    }
  } catch (_e) {
    // 文件缺失或格式错误：退回启发式判定
  }
  return out;
}

// 判定某 marketplace 目录属于官方还是第三方。
// 优先用 known_marketplaces.json 的 owner；缺失时按目录名启发式兜底。
function classifyMarketplace(dirName: string, owners: Record<string, string>): SkillSource {
  const owner = owners[dirName];
  if (owner) {
    return owner === 'anthropics' ? 'official' : 'thirdparty';
  }
  // 兜底：官方源的目录名包含 claude-plugins-official，或以 anthropics- 开头
  if (/claude-plugins-official/.test(dirName) || /^anthropics[-/]/.test(dirName)) {
    return 'official';
  }
  return 'thirdparty';
}

// 翻译缓存文件：Agent 翻译后写入，扩展读取以展示中文描述。
// 结构：{ "<skillName>": "<中文翻译>" }
function translationsFilePath(): string {
  return path.join(claudeDir(), 'skill-translations.json');
}

// 读取翻译缓存；文件不存在或格式非法时返回空对象（容错，不抛异常）。
function readSkillTranslations(): Record<string, string> {
  try {
    const raw = fs.readFileSync(translationsFilePath(), { encoding: 'utf8' });
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, string> = {};
      for (const k of Object.keys(obj)) {
        if (typeof obj[k] === 'string' && obj[k].trim()) {
          out[k] = obj[k];
        }
      }
      return out;
    }
  } catch (_e) {
    // 文件不存在或 JSON 解析失败：视为无翻译
  }
  return {};
}

// 读取所有 skills（用户全局 + 项目级 + 官方）
function readSkills(): SkillMeta[] {
  const skills: SkillMeta[] = [];
  const seenNames = new Set<string>(); // 去重：同名优先用户全局 > 项目级 > 官方

  // 1. 读取用户全局 skills (~/.claude/skills/)
  const userSkillsDir = path.join(claudeDir(), 'skills');
  try {
    const userDirs = fs.readdirSync(userSkillsDir);
    for (const dir of userDirs) {
      const skillPath = path.join(userSkillsDir, dir, 'SKILL.md');
      if (fs.existsSync(skillPath)) {
        try {
          const content = fs.readFileSync(skillPath, { encoding: 'utf8' });
          const meta = parseSkillMeta(content);
          if (meta && !seenNames.has(meta.name)) {
            seenNames.add(meta.name);
            skills.push({
              name: meta.name,
              description: meta.description,
              isOfficial: false,
              source: 'user',
              path: skillPath,
              userNote: skillNotes[meta.name],
              pinned: pinnedSkills.has(meta.name),
            });
          }
        } catch (_e) {
          // 读取失败跳过
        }
      }
    }
  } catch (_e) {
    // 目录不存在或无法读取
  }

  // 2. 读取项目级 skills (当前工作目录/.claude/skills/)
  const cwd = currentWorkspaceCwd();
  if (cwd) {
    const projectSkillsDir = path.join(cwd, '.claude', 'skills');
    try {
      const projectDirs = fs.readdirSync(projectSkillsDir);
      for (const dir of projectDirs) {
        const skillPath = path.join(projectSkillsDir, dir, 'SKILL.md');
        if (fs.existsSync(skillPath)) {
          try {
            const content = fs.readFileSync(skillPath, { encoding: 'utf8' });
            const meta = parseSkillMeta(content);
            if (meta && !seenNames.has(meta.name)) {
              seenNames.add(meta.name);
              skills.push({
                name: meta.name,
                description: meta.description,
                isOfficial: false,
                source: 'user',
                path: skillPath,
                userNote: skillNotes[meta.name],
                pinned: pinnedSkills.has(meta.name),
              });
            }
          } catch (_e) {
            // 读取失败跳过
          }
        }
      }
    } catch (_e) {
      // 项目目录不存在或无法读取
    }
  }

  // 读取插件 skills（官方 + 第三方 marketplace）
  // 收集所有包含 <skillName>/SKILL.md 的 "skills" 根目录（含来源分类），再统一扫描。
  try {
    const pluginSkillDirs: { skillsRoot: string; source: SkillSource }[] = [];
    const owners = readMarketplaceOwners();

    // 新结构（当前 Claude Code）：
    //   ~/.claude/plugins/marketplaces/<marketplace>/{plugins,external_plugins}/<plugin>/skills/<skill>/SKILL.md
    const marketplacesRoot = path.join(claudeDir(), 'plugins', 'marketplaces');
    if (fs.existsSync(marketplacesRoot)) {
      for (const marketplace of fs.readdirSync(marketplacesRoot)) {
        const source = classifyMarketplace(marketplace, owners);
        for (const group of ['plugins', 'external_plugins']) {
          const groupRoot = path.join(marketplacesRoot, marketplace, group);
          if (!fs.existsSync(groupRoot)) {
            continue;
          }
          try {
            for (const plugin of fs.readdirSync(groupRoot)) {
              const skillsRoot = path.join(groupRoot, plugin, 'skills');
              if (fs.existsSync(skillsRoot)) {
                pluginSkillDirs.push({ skillsRoot, source });
              }
            }
          } catch (_e) {
            // 该分组不可读，跳过
          }
        }
      }
    }

    // 旧结构兼容（官方 cache）：
    //   ~/.claude/plugins/cache/claude-plugins-official/<plugin>/skills/<skill>/SKILL.md
    const cacheRoot = path.join(claudeDir(), 'plugins', 'cache', 'claude-plugins-official');
    if (fs.existsSync(cacheRoot)) {
      try {
        for (const plugin of fs.readdirSync(cacheRoot)) {
          const skillsRoot = path.join(cacheRoot, plugin, 'skills');
          if (fs.existsSync(skillsRoot)) {
            pluginSkillDirs.push({ skillsRoot, source: 'official' });
          }
        }
      } catch (_e) {
        // cache 不可读，跳过
      }
    }

    // 统一扫描每个 skills 根目录下的 <skillName>/SKILL.md
    for (const { skillsRoot, source } of pluginSkillDirs) {
      let officialDirs: string[];
      try {
        officialDirs = fs.readdirSync(skillsRoot);
      } catch (_e) {
        continue;
      }
      for (const dir of officialDirs) {
        const skillPath = path.join(skillsRoot, dir, 'SKILL.md');
        if (fs.existsSync(skillPath)) {
          try {
            const content = fs.readFileSync(skillPath, { encoding: 'utf8' });
            const meta = parseSkillMeta(content);
            if (meta && !seenNames.has(meta.name)) {
              seenNames.add(meta.name);
              skills.push({
                name: meta.name,
                description: meta.description,
                isOfficial: true,
                source,
                path: skillPath,
                userNote: skillNotes[meta.name],
                pinned: pinnedSkills.has(meta.name),
              });
            }
          } catch (_e) {
            // 读取失败跳过
          }
        }
      }
    }
  } catch (_e) {
    // 读取官方 skills 失败，仅显示用户自定义
  }

  // 挂上中文翻译（若翻译缓存中存在同名条目）
  const translations = readSkillTranslations();
  for (const s of skills) {
    if (translations[s.name]) {
      s.translation = translations[s.name];
    }
  }

  // 排序：来源分组（自定义 > 官方 > 第三方），组内置顶优先，再按名称字母序
  const sourceRank: Record<SkillSource, number> = { user: 0, official: 1, thirdparty: 2 };
  skills.sort((a, b) => {
    if (sourceRank[a.source] !== sourceRank[b.source]) {
      return sourceRank[a.source] - sourceRank[b.source];
    }
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return skills;
}

// 把单个会话 transcript 渲染成 Markdown：仅保留用户输入(引用块)、助手正文、助手思考(折叠)，
// 丢弃所有 tool_use / tool_result。供卡片「复制为 Markdown」用。
function buildSessionMarkdown(file: string, title: string): string | undefined {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, { encoding: 'utf8' }).trim().split('\n');
  } catch (_e) {
    return undefined;
  }
  const parts: string[] = [];
  if (title) {
    parts.push('# ' + title);
  }
  const baseLen = parts.length;
  for (const line of lines) {
    let o: {
      message?: {
        role?: string;
        content?: string | Array<{ type?: string; text?: string; thinking?: string }>;
      };
    };
    try {
      o = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    const msg = o.message;
    if (!msg || !msg.role) {
      continue;
    }
    if (msg.role === 'user') {
      // 真实用户输入：content 为字符串，或数组里的 text 块；纯 tool_result 的 user 消息会被过滤掉。
      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((c) => c && c.type === 'text')
          .map((c) => c.text || '')
          .join('\n\n');
      }
      text = stripNoise(text);
      if (!text) {
        continue;
      }
      // 用 Markdown 引用块表示用户发言（与 Codex 导出风格一致）。
      parts.push(
        text
          .split('\n')
          .map((l) => (l ? '> ' + l : '>'))
          .join('\n')
      );
    } else if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (!c) {
          continue;
        }
        if (c.type === 'thinking' && c.thinking) {
          parts.push(
            '<details><summary>💭 思考</summary>\n\n' + String(c.thinking).trim() + '\n\n</details>'
          );
        } else if (c.type === 'text' && c.text) {
          parts.push(String(c.text).trim());
        }
        // tool_use 等其它块跳过。
      }
    }
  }
  return parts.length > baseLen ? parts.join('\n\n') : undefined;
}

// 把指定会话导出为 Markdown 并写入系统剪贴板。
async function exportSessionToClipboard(fullSid: string): Promise<void> {
  const cwd = currentWorkspaceCwd();
  const dir = cwd ? findProjectDir(cwd) : undefined;
  if (!dir) {
    vscode.window.showWarningMessage('Claude Context Monitor：未找到当前工作目录的会话文件。');
    return;
  }
  const file = path.join(dir, fullSid + '.jsonl');
  const parsed = parseTranscript(file, cwd || '');
  const title = (parsed && parsed.title) || fullSid.slice(0, 8);
  const md = buildSessionMarkdown(file, title);
  if (!md) {
    vscode.window.showWarningMessage('Claude Context Monitor：会话内容为空或读取失败。');
    return;
  }
  await vscode.env.clipboard.writeText(md);
  vscode.window.showInformationMessage('Claude Context Monitor：已复制会话 Markdown 到剪贴板。');
}

async function copyPlanToClipboard(fullSid: string, sourceOnly: boolean): Promise<void> {
  const cwd = currentWorkspaceCwd();
  const dir = cwd ? findProjectDir(cwd) : undefined;
  if (!dir) {
    vscode.window.showWarningMessage('Claude Context Monitor：未找到当前工作目录的会话文件。');
    return;
  }
  const file = path.join(dir, fullSid + '.jsonl');
  const parsed = parseTranscript(file, cwd || '');
  const plan = parsed && parsed.plan;
  if (!plan) {
    vscode.window.showWarningMessage('Claude Context Monitor：该会话未找到结构化计划。');
    return;
  }
  if (sourceOnly) {
    const src =
      plan.planFilePath || (plan.source && plan.source.file ? `${plan.source.file}:${plan.source.line}` : file);
    await vscode.env.clipboard.writeText(src);
    vscode.window.showInformationMessage('Claude Context Monitor：已复制计划地址到剪贴板。');
    return;
  }
  let body = plan.body;
  if (plan.planFilePath) {
    try {
      body = fs.readFileSync(plan.planFilePath, { encoding: 'utf8' });
    } catch (_e) {
      body = plan.body;
    }
  }
  await vscode.env.clipboard.writeText(body);
  vscode.window.showInformationMessage('Claude Context Monitor：已复制计划内容到剪贴板。');
}

// 统一构造发给 webview 的 skills 数据（含翻译文件路径与自定义标签）。
function buildSkillsMessage(): {
  type: string;
  skills: SkillMeta[];
  translationsFile: string;
  customTags: string[];
  tagMembers: Record<string, string[]>;
  customMembers: string[];
} {
  return {
    type: 'skillsData',
    skills: readSkills(),
    translationsFile: translationsFilePath(),
    customTags,
    tagMembers,
    customMembers,
  };
}

// 会话面板：卡片式展示当前工作目录下的所有活跃会话，跟随 refresh() 实时刷新。
class PanelProvider implements vscode.WebviewViewProvider {
  private readonly views = new Set<vscode.WebviewView>();
  private last: { data: Usage | undefined; cwd: string | undefined } = {
    data: undefined,
    cwd: undefined,
  };

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.views.add(view);
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => {
      this.views.delete(view);
    });
    // 面板重新可见时补推一次最新数据（隐藏期间 postMessage 会被忽略）。
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.post(view);
      }
    });
    // 接收 webview 的归档/还原/改上限指令，写入 globalState 后立即刷新。
    view.webview.onDidReceiveMessage((msg: {
      type: string;
      sid?: string;
      limit?: number;
      skillName?: string;
      note?: string;
      newContent?: string;
      tag?: string;
      members?: string[];
      email?: string;
      password?: string;
      deviceId?: number;
      size?: number;
    }) => {
      // ---- reclaude 额度 tab ----
      if (msg.type === 'reclaudeGetState' || msg.type === 'reclaudeRefresh') {
        if (!reclaudeSession) return;
        // 首次打开才整页 loading；刷新（含 2 分钟自动轮询）静默，不闪 loading
        if (msg.type === 'reclaudeGetState') this.postReclaude({ status: 'loading' });
        const p =
          msg.type === 'reclaudeGetState'
            ? reclaudeSession.getState()
            : reclaudeSession.refresh();
        p.then((s) => this.postReclaude(s)).catch((err) =>
          this.postReclaude({ status: 'error', message: String(err) })
        );
        return;
      }
      if (msg.type === 'reclaudeLogin') {
        if (!reclaudeSession) return;
        this.postReclaude({ status: 'loading' });
        reclaudeSession
          .login(msg.email || '', msg.password || '')
          .then((s) => this.postReclaude(s))
          .catch((err) => this.postReclaude({ status: 'error', message: String(err) }));
        return;
      }
      if (msg.type === 'reclaudeLogout') {
        if (!reclaudeSession) return;
        reclaudeSession.logout().then((s) => this.postReclaude(s));
        return;
      }
      if (msg.type === 'reclaudeSetDevice') {
        if (!reclaudeSession) return;
        this.postReclaude({ status: 'loading' });
        reclaudeSession
          .setDevice(typeof msg.deviceId === 'number' ? msg.deviceId : 0)
          .then((s) => this.postReclaude(s))
          .catch((err) => this.postReclaude({ status: 'error', message: String(err) }));
        return;
      }
      if (msg.type === 'reclaudeSetCarpool') {
        if (!reclaudeSession) return;
        this.postReclaude({ status: 'loading' });
        reclaudeSession
          .setCarpool(msg.size === 2 ? 2 : 4)
          .then((s) => this.postReclaude(s))
          .catch((err) => this.postReclaude({ status: 'error', message: String(err) }));
        return;
      }
      if (msg.type === 'getSkills') {
        // 获取 skills 列表
        view.webview.postMessage(buildSkillsMessage());
        return;
      }
      if (msg.type === 'refreshSkills') {
        // 手动刷新：重新扫描目录并给出明确提示
        const payload = buildSkillsMessage();
        view.webview.postMessage(payload);
        vscode.window.showInformationMessage('Claude Skills 已刷新：共 ' + payload.skills.length + ' 个');
        return;
      }
      if (msg.type === 'updateNote' && msg.skillName && msg.note !== undefined) {
        // 保存备注
        if (msg.note) {
          skillNotes[msg.skillName] = msg.note;
        } else {
          delete skillNotes[msg.skillName];
        }
        persistSkillNotes();
        view.webview.postMessage(buildSkillsMessage());
        return;
      }
      if (msg.type === 'togglePin' && msg.skillName) {
        if (pinnedSkills.has(msg.skillName)) {
          pinnedSkills.delete(msg.skillName);
        } else {
          pinnedSkills.add(msg.skillName);
        }
        persistPinnedSkills();
        view.webview.postMessage(buildSkillsMessage());
        return;
      }
      if (msg.type === 'editSkill' && msg.skillName) {
        // 打开用户 skill 文件进行编辑
        const skill = readSkills().find((s) => s.name === msg.skillName && !s.isOfficial);
        if (skill) {
          const uri = vscode.Uri.file(skill.path);
          vscode.window.showTextDocument(uri, { preview: false });
        }
        return;
      }
      if (msg.type === 'createTag') {
        // 新建自定义标签：弹原生输入框，取名后建空标签
        vscode.window
          .showInputBox({
            prompt: '新建自定义标签',
            placeHolder: '例如：常用、前端、我的收藏',
            validateInput: (v) => {
              const name = (v || '').trim();
              if (!name) return '标签名不能为空';
              if (['官方', '第三方', '自定义', '全部'].includes(name)) return '不能与内置分类同名';
              if (customTags.includes(name)) return '该标签已存在';
              return undefined;
            },
          })
          .then((v) => {
            const name = (v || '').trim();
            if (!name) return;
            customTags.push(name);
            if (!tagMembers[name]) tagMembers[name] = [];
            persistCustomTags();
            view.webview.postMessage({ ...buildSkillsMessage(), focusTag: name });
          });
        return;
      }
      if (msg.type === 'deleteTag' && msg.tag) {
        const tag = msg.tag;
        vscode.window
          .showWarningMessage('删除标签「' + tag + '」？（不会删除 Skill 本身）', { modal: true }, '删除')
          .then((choice) => {
            if (choice !== '删除') return;
            customTags = customTags.filter((t) => t !== tag);
            delete tagMembers[tag];
            persistCustomTags();
            view.webview.postMessage(buildSkillsMessage());
          });
        return;
      }
      if (msg.type === 'setTagMembers' && msg.tag && Array.isArray(msg.members)) {
        if (msg.tag === '__custom__') {
          // 内置「自定义」的手动成员（本地来源的 skill 不在此列，由来源自动归入）
          customMembers = msg.members.slice();
          persistCustomTags();
        } else if (customTags.includes(msg.tag)) {
          tagMembers[msg.tag] = msg.members.slice();
          persistCustomTags();
        }
        view.webview.postMessage(buildSkillsMessage());
        return;
      }
      if (!msg.sid) {
        return;
      }
      if (msg.type === 'archive') {
        archivedSessions.add(msg.sid);
        persistArchived();
      } else if (msg.type === 'unarchive') {
        archivedSessions.delete(msg.sid);
        persistArchived();
      } else if (msg.type === 'setLimit') {
        if (msg.limit === 200000 || msg.limit === 1000000) {
          limitOverrides[msg.sid] = msg.limit;
        } else {
          delete limitOverrides[msg.sid]; // 0/其它 = 恢复自动
        }
        persistOverrides();
      } else if (msg.type === 'export') {
        exportSessionToClipboard(msg.sid); // 异步写剪贴板，自带提示，不触发刷新
        return;
      } else if (msg.type === 'copyPlan') {
        copyPlanToClipboard(msg.sid, false);
        return;
      } else if (msg.type === 'copyPlanSource') {
        copyPlanToClipboard(msg.sid, true);
        return;
      }
      refresh();
    });
    // webview 加载完成后主动拉一次。
    this.post();
  }

  // 由 refresh() 调用，推送最新占用数据。
  update(data: Usage | undefined, cwd: string | undefined): void {
    this.last = { data, cwd };
    this.post();
  }

  // 翻译缓存文件变化时调用：向所有可见面板重推 skills（含最新翻译）。
  postSkills(): void {
    if (this.views.size === 0) {
      return;
    }
    const payload = buildSkillsMessage();
    for (const view of this.views) {
      view.webview.postMessage(payload);
    }
  }

  // 广播 reclaude 额度状态到所有可见面板。
  postReclaude(state: ReclaudeState): void {
    for (const view of this.views) {
      view.webview.postMessage({ type: 'reclaudeState', state });
    }
  }

  private post(view?: vscode.WebviewView): void {
    const targets = view ? [view] : [...this.views];
    if (targets.length === 0) {
      return;
    }
    const { data, cwd } = this.last;
    const main0 =
      data &&
      (data.siblings.find(
        (s) => !s.archived && s.tokens === data.tokens && s.limit === data.limit
      ) ||
        data.siblings.find((s) => !s.archived));
    const sessions = data
      ? data.siblings.map((s) => ({
          title: s.title,
          sid: s.sid,
          fullSid: s.fullSid,
          model: prettyModel(s.model),
          pct: s.pct,
          tokens: s.tokens,
          limit: s.limit,
          ts: s.ts,
          archived: s.archived,
          overLimit: s.overLimit,
          thinking: s.thinking,
          awaiting: s.awaiting,
          todo: s.todo,
          plan: s.plan,
          override: limitOverrides[s.fullSid] || 0, // 0=自动
          current: s === main0,
        }))
      : [];
    const payload = {
      cwd: cwd || '',
      count: sessions.filter((s) => !s.archived).length,
      sessions,
      now: Math.floor(Date.now() / 1000),
    };
    for (const target of targets) {
      target.webview.postMessage(payload);
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = String(Date.now()) + String(Math.floor(Math.random() * 1e6));
    const csp =
      `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; ` +
      `script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root { color-scheme: light dark; }
  body {
    --ctx-bar-bg: rgba(128,128,128,.28);
    --ctx-bar-fill: #3fb950;
    --ctx-bar-width: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }
  .tabs {
    display: flex;
    gap: 2px;
    padding: 4px 8px;
    background: var(--vscode-sideBar-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25));
    flex: none;
  }
  .tab {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 6px 12px;
    cursor: pointer;
    font-size: 13px;
    color: var(--vscode-descriptionForeground);
    background: transparent;
    border-radius: 4px;
    transition: all 0.2s;
    position: relative;
  }
  .tab:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.1));
    color: var(--vscode-foreground);
  }
  .tab.active {
    color: var(--vscode-foreground);
    background: var(--vscode-tab-activeBackground, rgba(128,128,128,.15));
  }
  .tab.active::after {
    content: '';
    position: absolute;
    bottom: 0;
    left: 8px;
    right: 8px;
    height: 2px;
    background: var(--vscode-focusBorder);
  }
  .tab-icon {
    font-size: 14px;
    opacity: 0.9;
    display: inline-flex;
    align-items: center;
  }
  .tab-icon svg {
    width: 15px;
    height: 15px;
  }
  /* 内联 SVG 图标基准尺寸；随文字颜色（currentColor）自适应主题 */
  .ico {
    width: 14px;
    height: 14px;
    flex: none;
    vertical-align: -0.15em;
  }
  .tab-content {
    display: none;
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
  }
  .tab-content.active {
    display: flex;
    flex-direction: column;
  }
  .head { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 8px; word-break: break-all; }
  .head b { color: var(--vscode-foreground); }
  .empty { color: var(--vscode-descriptionForeground); padding: 16px 4px; line-height: 1.6; }
  .sessions-content {
    padding: 8px;
    flex: 1;
    overflow-y: auto;
  }
  .card {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25));
    border-radius: 7px;
    padding: 8px 10px;
    margin-bottom: 7px;
    background: var(--vscode-editorWidget-background, transparent);
  }
  .card.current { border-color: var(--vscode-focusBorder); }
  .card.over { border-color: var(--vscode-charts-red, #f14c4c); }
  .card.arch { opacity: .7; }
  .session-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 7px;
  }
  .session-main {
    min-width: 0;
    color: var(--vscode-foreground);
    font-size: 13px;
    font-weight: 700;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-state { display: flex; gap: 5px; flex: none; align-items: center; }
  .flag {
    font-size: 10px; padding: 1px 6px; border-radius: 9px; white-space: nowrap;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
  }
  .flag.warn { background: var(--vscode-charts-red, #f14c4c); color: #fff; }
  .flag.think {
    background: transparent;
    border: 1px solid var(--vscode-descriptionForeground);
    color: var(--vscode-descriptionForeground);
  }
  .flag.ask { background: var(--vscode-charts-blue, #3794ff); color: #fff; }
  .iconbtn {
    font-size: 12px; line-height: 1; padding: 2px 5px; border-radius: 4px; cursor: pointer;
    background: transparent; color: var(--vscode-descriptionForeground);
    border: 1px solid transparent;
  }
  .iconbtn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2)); color: var(--vscode-foreground); }
  /* 模型 + 更新时间一行（左右分布），占用百分比与进度条整合为视觉核心 */
  .info-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 9px;
  }
  .info-model {
    min-width: 0;
    color: var(--vscode-foreground);
    font-size: 13px;
    font-weight: 600;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .info-time {
    flex: none;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  /* 占用：大号百分比靠左，已用/上限靠右底对齐 */
  .ctx-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .ctx-pct {
    font-size: 26px;
    font-weight: 800;
    line-height: 1;
  }
  .ctx-tok {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .ctx-tok b { color: var(--vscode-foreground); font-weight: 600; }
  .bar {
    height: 6px;
    border-radius: 999px;
    margin-top: 8px;
    background-color: var(--ctx-bar-bg);
    overflow: hidden;
  }
  .fill {
    display: block;
    min-width: 2px;
    width: var(--ctx-bar-width, 0);
    height: 100%;
    border-radius: 999px;
    background-color: var(--ctx-bar-fill);
    transition: width .3s;
  }
  .todo {
    margin-top: 8px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.22));
    padding-top: 6px;
  }
  .todo-head {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    line-height: 1.3;
    cursor: pointer;
    user-select: none;
  }
  .todo-head:hover { color: var(--vscode-foreground); }
  .todo-summary {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .todo-list {
    margin-top: 6px;
    display: grid;
    gap: 5px;
  }
  .todo-item {
    display: grid;
    grid-template-columns: 14px minmax(0, 1fr);
    gap: 6px;
    align-items: start;
    color: var(--vscode-foreground);
    font-size: 11px;
    line-height: 1.35;
  }
  .todo-state {
    font-size: 10px;
    line-height: 14px;
    text-align: center;
    color: var(--vscode-descriptionForeground);
  }
  .todo-item.done { color: var(--vscode-descriptionForeground); }
  .todo-item.doing .todo-state { color: var(--vscode-charts-blue, #3794ff); }
  .todo-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .todo-active {
    color: var(--vscode-descriptionForeground);
    margin-top: 1px;
  }
  .plan-body {
    margin-top: 6px;
    max-height: 280px;
    overflow: auto;
    padding: 7px 8px;
    border-radius: 6px;
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.12));
    color: var(--vscode-foreground);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .plan-actions {
    display: flex;
    gap: 6px;
    margin-top: 6px;
  }
  .plan-copy {
    border: 1px solid var(--vscode-button-border, transparent);
    border-radius: 4px;
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.18));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    cursor: pointer;
    font-size: 11px;
    line-height: 1;
    padding: 4px 7px;
  }
  .plan-copy:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.28));
  }
  .lbl { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .arctitle {
    font-size: 11px; color: var(--vscode-descriptionForeground); cursor: pointer;
    margin: 12px 0 6px; user-select: none; display: flex; align-items: center; gap: 4px;
  }
  .arctitle:hover { color: var(--vscode-foreground); }
  .arrow { transition: transform .15s; display: inline-block; }
  .arrow.open { transform: rotate(90deg); }
  @media (max-width: 240px) {
    .info-row { flex-wrap: wrap; gap: 2px 8px; }
    .ctx-pct { font-size: 22px; }
  }
  /* Skills 面板样式 */
  .skills-content {
    padding: 8px;
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .search-box {
    margin-bottom: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.15));
    flex: none;
  }
  .skill-stats {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 6px;
  }
  .skill-stats b {
    color: var(--vscode-foreground);
  }
  .search-input {
    width: 100%;
    padding: 6px 8px;
    font-size: 13px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,.25));
    border-radius: 4px;
    outline: none;
    box-sizing: border-box;
  }
  .search-input:focus {
    border-color: var(--vscode-focusBorder);
  }
  .skill-card {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25));
    border-radius: 7px;
    padding: 8px 10px;
    margin-bottom: 7px;
    background: var(--vscode-editorWidget-background, transparent);
    cursor: pointer;
    transition: all 0.15s;
  }
  .skill-card:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,.1));
    border-color: var(--vscode-panel-border);
  }
  .skill-card.pinned {
    border-color: var(--vscode-charts-yellow, #cca700);
  }
  .skill-card.expanded .skill-desc {
    -webkit-line-clamp: unset;
    max-height: none;
  }
  .skill-card:not(.expanded) .skill-detail {
    display: none;
  }
  .skill-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 7px;
  }
  .skill-name {
    font-size: 13px;
    font-weight: 700;
    color: var(--vscode-foreground);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: 1.3;
  }
  .skill-actions {
    display: flex;
    gap: 5px;
    flex: none;
    align-items: center;
  }
  .skill-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 3px;
    border-radius: 4px;
    cursor: pointer;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    border: 1px solid transparent;
    line-height: 1;
  }
  .skill-btn:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2));
    color: var(--vscode-foreground);
  }
  /* 已置顶（星标点亮）与已翻译（地球点亮）按钮高亮 */
  .skill-btn.active {
    color: var(--vscode-charts-yellow, #cca700);
  }
  .skill-desc {
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
    line-height: 1.5;
    margin-bottom: 7px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .skill-detail {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.12));
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    line-height: 1.5;
  }
  .skill-path {
    display: flex;
    align-items: flex-start;
    gap: 5px;
    font-family: var(--vscode-editor-font-family, monospace);
    word-break: break-all;
    opacity: 0.7;
  }
  .skill-path .ico {
    width: 12px;
    height: 12px;
    margin-top: 1px;
  }
  .skill-note {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--vscode-charts-blue, #3794ff);
    font-style: italic;
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.12));
    cursor: pointer;
  }
  .skill-note .ico {
    width: 12px;
    height: 12px;
  }
  .skill-note:hover {
    opacity: 0.8;
  }
  .skill-note-editor {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.12));
  }
  .skill-note-input {
    width: 100%;
    padding: 4px 6px;
    font-size: 11px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-focusBorder);
    border-radius: 3px;
    outline: none;
    box-sizing: border-box;
    margin-bottom: 4px;
  }
  .skill-note-actions {
    display: flex;
    gap: 4px;
    justify-content: flex-end;
  }
  .skill-note-btn {
    padding: 2px 8px;
    font-size: 11px;
    border-radius: 3px;
    cursor: pointer;
    border: none;
    outline: none;
  }
  .skill-note-btn.save {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .skill-note-btn.save:hover {
    background: var(--vscode-button-hoverBackground);
  }
  .skill-note-btn.cancel {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .skill-note-btn.cancel:hover {
    background: var(--vscode-button-secondaryHoverBackground);
  }
  .skill-badges {
    display: flex;
    gap: 5px;
    align-items: center;
    margin-top: 7px;
  }
  .skill-badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 10px;
    padding: 1px 6px 1px 5px;
    border-radius: 9px;
    white-space: nowrap;
  }
  .skill-badge .ico {
    width: 11px;
    height: 11px;
    vertical-align: middle;
  }
  .skill-badge.official {
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
  }
  .skill-badge.user {
    background: var(--vscode-charts-green, #89d185);
    color: #000;
  }
  .skill-badge.pinned {
    background: var(--vscode-charts-yellow, #cca700);
    color: #000;
  }
  .skill-badge.thirdparty {
    background: var(--vscode-charts-purple, #b180d7);
    color: #000;
  }
  .skill-badge.translated {
    background: var(--vscode-charts-blue, #3794ff);
    color: #fff;
  }
  /* 分组标题 */
  .skill-group-title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 700;
    color: var(--vscode-foreground);
    text-transform: none;
    margin: 10px 0 6px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2));
  }
  .skill-group-title:first-child {
    margin-top: 0;
  }
  .skill-group-title .ico {
    width: 14px;
    height: 14px;
    opacity: 0.85;
  }
  .skill-group-count {
    font-size: 10px;
    font-weight: 600;
    padding: 0 6px;
    border-radius: 9px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    margin-left: auto;
  }
  /* 已翻译的卡片翻译按钮：蓝色高亮 */
  .skill-btn.translated {
    color: var(--vscode-charts-blue, #3794ff);
  }
  /* 展开区中的英文原文 */
  .skill-orig {
    margin-bottom: 6px;
    line-height: 1.5;
    opacity: 0.85;
  }
  .skill-orig-label {
    display: inline-block;
    font-size: 10px;
    padding: 0 5px;
    margin-right: 5px;
    border-radius: 8px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    vertical-align: middle;
  }
  /* 批量翻译工具栏 */
  .skill-toolbar {
    margin-top: 8px;
  }
  .skill-toolbar:empty {
    margin-top: 0;
  }
  .skill-translate-all {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    padding: 5px 8px;
    font-size: 11px;
    border-radius: 4px;
    cursor: pointer;
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.18));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
  }
  .skill-translate-all:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.28));
  }
  .skill-translate-all .ico {
    width: 13px;
    height: 13px;
  }
  .skill-translate-done {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--vscode-charts-green, #89d185);
  }
  .empty-skills {
    color: var(--vscode-descriptionForeground);
    padding: 16px 4px;
    line-height: 1.6;
    text-align: center;
  }
  /* ===== 顶部类型标签导航栏 ===== */
  .skill-nav {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    padding: 0 0 8px;
    flex: none;
  }
  .nav-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    font-size: 11px;
    border-radius: 12px;
    cursor: pointer;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3));
    background: transparent;
    color: var(--vscode-descriptionForeground);
    white-space: nowrap;
  }
  .nav-chip:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,.12));
    color: var(--vscode-foreground);
  }
  .nav-chip.active {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border-color: var(--vscode-button-background);
  }
  .nav-chip .ico { width: 12px; height: 12px; }
  .nav-chip-del {
    display: inline-flex;
    align-items: center;
    margin: 0 -4px 0 1px;
    border-radius: 50%;
    opacity: 0.6;
  }
  .nav-chip-del .ico { width: 11px; height: 11px; }
  .nav-chip-del:hover { opacity: 1; background: rgba(128,128,128,.35); }
  .nav-add { padding: 3px 7px; }
  .nav-add .ico { width: 13px; height: 13px; }
  .nav-refresh { padding: 3px 7px; }
  .nav-refresh .ico { width: 13px; height: 13px; }
  @keyframes skillspin { to { transform: rotate(360deg); } }
  .nav-refresh.spin svg { animation: skillspin 0.7s linear; transform-origin: center; }
  /* 标签视图下的「添加/管理成员」按钮 */
  .skill-tag-add {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    padding: 5px 8px;
    font-size: 11px;
    border-radius: 4px;
    cursor: pointer;
    border: 1px dashed var(--vscode-button-border, rgba(128,128,128,.5));
    background: transparent;
    color: var(--vscode-foreground);
  }
  .skill-tag-add:hover { background: var(--vscode-list-hoverBackground, rgba(128,128,128,.12)); }
  .skill-tag-add .ico { width: 13px; height: 13px; }
  /* ===== 标签成员选择器（覆盖层）===== */
  .skill-picker {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: none;
    align-items: center;
    justify-content: center;
    background: rgba(0,0,0,.45);
    padding: 16px;
    box-sizing: border-box;
  }
  .picker-panel {
    display: flex;
    flex-direction: column;
    width: 100%;
    max-width: 460px;
    max-height: 100%;
    background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35));
    border-radius: 8px;
    overflow: hidden;
    box-shadow: 0 6px 24px rgba(0,0,0,.35);
  }
  .picker-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    font-size: 12px;
    font-weight: 700;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2));
  }
  .picker-head span:first-child { flex: 1; }
  .picker-x {
    display: inline-flex;
    padding: 3px;
    border-radius: 4px;
    cursor: pointer;
    background: transparent;
    border: none;
    color: var(--vscode-descriptionForeground);
  }
  .picker-x .ico { width: 15px; height: 15px; }
  .picker-x:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2)); color: var(--vscode-foreground); }
  .picker-panel .search-input { margin: 10px 12px 6px; width: auto; }
  .picker-list { overflow-y: auto; padding: 4px 8px 8px; flex: 1; }
  .pick-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 6px;
    border-radius: 5px;
    cursor: pointer;
  }
  .pick-row:hover { background: var(--vscode-list-hoverBackground, rgba(128,128,128,.12)); }
  .pick-row.on { background: var(--vscode-list-activeSelectionBackground, rgba(55,148,255,.18)); }
  .pick-row.locked { cursor: default; opacity: 0.75; }
  .pick-row.locked .pick-box { opacity: 0.7; }
  .pick-box {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    flex: none;
    margin-top: 1px;
    border-radius: 4px;
    border: 1.5px solid var(--vscode-checkbox-border, rgba(128,128,128,.6));
    color: #fff;
  }
  .pick-row.on .pick-box {
    background: var(--vscode-charts-blue, #3794ff);
    border-color: var(--vscode-charts-blue, #3794ff);
  }
  .pick-box .ico { width: 12px; height: 12px; }
  .pick-info { display: flex; flex-direction: column; min-width: 0; }
  .pick-name { font-size: 12px; font-weight: 600; color: var(--vscode-foreground); }
  .pick-src {
    font-size: 9px;
    margin-left: 6px;
    padding: 0 5px;
    border-radius: 8px;
    font-weight: 500;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    vertical-align: middle;
  }
  .pick-desc {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    line-height: 1.4;
    margin-top: 2px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .picker-foot {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2));
  }
  .picker-count { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .picker-btn {
    padding: 4px 14px;
    font-size: 12px;
    border-radius: 4px;
    cursor: pointer;
    border: none;
  }
  .picker-btn.save { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .picker-btn.save:hover { background: var(--vscode-button-hoverBackground); }
  .picker-btn.cancel { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .picker-btn.cancel:hover { background: var(--vscode-button-secondaryHoverBackground); }

  /* ---- 额度 tab ---- */
  .rc-wrap { padding: 14px 12px; display: flex; flex-direction: column; gap: 14px; }
  /* 登录 */
  .rc-login { display: flex; flex-direction: column; gap: 9px; padding: 6px 2px; }
  .rc-login-title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
  .rc-login-sub { font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
  .rc-input {
    width: 100%; box-sizing: border-box; padding: 8px 10px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35)); border-radius: 6px;
    font-size: 13px; outline: none; transition: border-color .15s ease;
  }
  .rc-input::placeholder { color: var(--vscode-input-placeholderForeground, var(--vscode-descriptionForeground)); }
  .rc-input:focus { border-color: var(--vscode-focusBorder); }
  .rc-btn-primary {
    width: 100%; padding: 9px 12px; margin-top: 2px; border: none; border-radius: 6px; cursor: pointer;
    font-size: 13px; font-weight: 600;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    transition: background .15s ease;
  }
  .rc-btn-primary:hover { background: var(--vscode-button-hoverBackground); }
  .rc-btn-primary:disabled { opacity: .55; cursor: default; }
  .rc-btn-secondary { padding: 6px 12px; border: none; border-radius: 6px; cursor: pointer; font-size: 13px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .rc-btn-link { background: none; border: none; color: var(--vscode-textLink-foreground); cursor: pointer; font-size: 12px; padding: 4px; }
  .rc-hint { font-size: 11px; color: var(--vscode-descriptionForeground); line-height: 1.65; margin-top: 2px; }
  .rc-msg { font-size: 12px; padding: 7px 9px; border-radius: 5px; background: rgba(128,128,128,.12); line-height: 1.5; }
  .rc-msg-err { color: var(--vscode-errorForeground); background: rgba(244,71,71,.12); }
  .rc-loading, .rc-error { padding: 24px 4px; color: var(--vscode-descriptionForeground); display: flex; flex-direction: column; gap: 12px; align-items: flex-start; }
  /* 头部：设备下拉 + 操作图标 */
  .rc-head { display: flex; align-items: center; gap: 6px; }
  .rc-device-select {
    flex: 1; min-width: 0; padding: 6px 9px; font-size: 12px; border-radius: 6px;
    background: var(--vscode-dropdown-background, var(--vscode-input-background));
    color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
    border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, rgba(128,128,128,.35)));
    outline: none; cursor: pointer;
  }
  .rc-device-select:focus { border-color: var(--vscode-focusBorder); }
  .rc-icon-btn {
    flex: none; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
    border: none; border-radius: 6px; background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground));
    cursor: pointer; transition: background .15s ease;
  }
  .rc-icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.12)); }
  .rc-icon-btn svg { width: 15px; height: 15px; opacity: .85; }
  /* 拼车类型切换（黑白、紧凑） */
  .rc-carpool { display: flex; align-items: center; gap: 7px; }
  .rc-carpool-label { font-size: 11px; color: var(--vscode-descriptionForeground); flex: none; }
  .rc-seg { display: inline-flex; border: 1px solid var(--vscode-input-border, rgba(128,128,128,.3)); border-radius: 4px; overflow: hidden; }
  .rc-seg button { padding: 2px 8px; border: none; background: transparent; color: var(--vscode-descriptionForeground); cursor: pointer; font-size: 11px; line-height: 1.7; }
  .rc-seg button + button { border-left: 1px solid var(--vscode-input-border, rgba(128,128,128,.3)); }
  .rc-seg button:hover:not(.active) { color: var(--vscode-foreground); }
  .rc-seg button.active { background: var(--vscode-foreground); color: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
  .rc-carpool-hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-left: auto; font-variant-numeric: tabular-nums; }
  /* 周额度卡 */
  .rc-weekly { padding: 15px 16px 16px; border-radius: 12px; background: var(--vscode-tab-activeBackground, rgba(128,128,128,.08)); border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18)); }
  .rc-weekly-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .rc-weekly-label { font-size: 12px; color: var(--vscode-descriptionForeground); }
  .rc-weekly-pct { font-size: 30px; font-weight: 700; line-height: 1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .rc-weekly-bar { height: 8px; border-radius: 999px; background: rgba(128,128,128,.2); overflow: hidden; }
  .rc-weekly-bar > i { display: block; height: 100%; width: 0; border-radius: 999px; background: #3fb950; transition: width .6s cubic-bezier(0.22,1,0.36,1); }
  .rc-weekly-sub { margin-top: 10px; font-size: 13px; font-variant-numeric: tabular-nums; }
  .rc-weekly-sub #rcWeeklyUsed { font-weight: 700; color: var(--vscode-foreground); }
  .rc-weekly-quota { color: var(--vscode-descriptionForeground); }
  .rc-weekly-updated { font-size: 11px; color: var(--vscode-descriptionForeground); }
  /* 每台设备明细 */
  .rc-devusage { display: flex; flex-direction: column; gap: 4px; padding-top: 12px; border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.15)); }
  .rc-devusage-title { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
  .rc-devrow { display: flex; flex-direction: column; gap: 6px; padding: 5px 0; }
  .rc-devrow-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  .rc-devrow-name { font-size: 12px; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--vscode-foreground); }
  .rc-devrow-pct { font-size: 13px; font-weight: 700; flex: none; font-variant-numeric: tabular-nums; }
  .rc-devrow-bot { display: flex; align-items: center; gap: 10px; }
  .rc-devrow-bar { flex: 1; height: 5px; border-radius: 999px; background: rgba(128,128,128,.18); overflow: hidden; }
  .rc-devrow-bar > i { display: block; height: 100%; width: 0; border-radius: 999px; background: var(--vscode-charts-blue, #4c9df0); }
  .rc-devrow-usd { font-size: 12px; font-weight: 600; flex: none; min-width: 54px; text-align: right; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  @media (prefers-reduced-motion: reduce) {
    .rc-weekly-bar > i, .rc-devrow-bar > i, .rc-input, .rc-btn-primary, .rc-icon-btn { transition: none; }
  }
</style>
</head>
<body>
  <div class="tabs">
    <div class="tab active" data-tab="sessions">
      <span class="tab-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>
      <span>会话</span>
    </div>
    <div class="tab" data-tab="skills">
      <span class="tab-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></span>
      <span>Skills</span>
    </div>
    <div class="tab" data-tab="usage">
      <span class="tab-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg></span>
      <span>额度</span>
    </div>
  </div>
  <div id="tab-sessions" class="tab-content active">
    <div class="sessions-content">
      <div class="head" id="head"></div>
      <div id="list"></div>
      <div id="archived"></div>
    </div>
  </div>
  <div id="tab-skills" class="tab-content">
    <div class="skills-content">
      <div class="skill-nav" id="skillNav"></div>
      <div class="search-box">
        <div class="skill-stats" id="skillStats"></div>
        <input type="text" class="search-input" id="skillSearch" placeholder="搜索 Skill 名称或备注...">
        <div class="skill-toolbar" id="skillToolbar"></div>
      </div>
      <div id="skillList"></div>
    </div>
    <div class="skill-picker" id="skillPicker" style="display:none">
      <div class="picker-panel">
        <div class="picker-head">
          <span id="pickerTitle">选择 Skill</span>
          <button class="picker-x" data-act="pickerClose" title="关闭"></button>
        </div>
        <input type="text" class="search-input" id="pickerSearch" placeholder="搜索 Skill...">
        <div class="picker-list" id="pickerList"></div>
        <div class="picker-foot">
          <span class="picker-count" id="pickerCount"></span>
          <span style="flex:1"></span>
          <button class="picker-btn cancel" data-act="pickerClose">取消</button>
          <button class="picker-btn save" data-act="pickerSave">确定</button>
        </div>
      </div>
    </div>
  </div>
  <div id="tab-usage" class="tab-content">
    <div class="rc-wrap">
      <!-- 登录页 -->
      <div id="rcLogin" class="rc-login" style="display:none">
        <div class="rc-login-title">登录 reclaude.ai</div>
        <div class="rc-login-sub">查看你的用量额度（花费 / tokens）</div>
        <div id="rcLoginMsg" class="rc-msg" style="display:none"></div>
        <input type="text" id="rcEmail" class="rc-input" placeholder="邮箱" autocomplete="off" spellcheck="false">
        <input type="password" id="rcPassword" class="rc-input" placeholder="密码">
        <button id="rcLoginBtn" class="rc-btn-primary">登录</button>
        <div class="rc-hint">账号密码加密存于系统钥匙串（Windows 凭据管理器），仅用于向 reclaude.ai 请求你的用量；会话过期时自动重登，无需再手动操作。org_id 登录后自动获取，无需填写。</div>
      </div>
      <!-- 加载中 -->
      <div id="rcLoading" class="rc-loading" style="display:none">正在获取用量…</div>
      <!-- 出错 -->
      <div id="rcError" class="rc-error" style="display:none">
        <div id="rcErrorMsg" class="rc-msg rc-msg-err"></div>
        <button id="rcRetryBtn" class="rc-btn-secondary">重试</button>
        <button id="rcReloginBtn" class="rc-btn-link">重新登录</button>
      </div>
      <!-- 数据 -->
      <div id="rcData" class="rc-data" style="display:none">
        <div class="rc-head">
          <select id="rcDevice" class="rc-device-select" aria-label="选择设备"></select>
          <button class="rc-icon-btn" id="rcRefreshBtn" title="刷新" aria-label="刷新"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg></button>
          <button class="rc-icon-btn" id="rcLogoutBtn" title="退出登录" aria-label="退出登录"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg></button>
        </div>
        <div class="rc-carpool">
          <span class="rc-carpool-label">拼车</span>
          <div class="rc-seg" id="rcCarpool" role="group" aria-label="拼车类型">
            <button data-size="4">4人车</button>
            <button data-size="2">双人车</button>
          </div>
          <span class="rc-carpool-hint" id="rcCarpoolHint"></span>
        </div>
        <div class="rc-weekly">
          <div class="rc-weekly-head">
            <span class="rc-weekly-label">本周额度 · 7 天</span>
            <span class="rc-weekly-pct" id="rcWeeklyPct">0%</span>
          </div>
          <div class="rc-weekly-bar"><i id="rcWeeklyFill"></i></div>
          <div class="rc-weekly-sub"><span id="rcWeeklyUsed">$0</span><span class="rc-weekly-quota"> / <span id="rcWeeklyQuota">$2000</span></span></div>
          <div class="rc-devusage" id="rcDevUsage" style="display:none"></div>
        </div>
        <div class="rc-weekly-updated" id="rcHeroUpdated"></div>
      </div>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  // 内联 SVG 图标库（线性风格，stroke=currentColor 自适应主题明暗）
  const SVG_HEAD = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
  const ICON = {
    chat: SVG_HEAD + '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    zap: SVG_HEAD + '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    copy: SVG_HEAD + '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    globe: SVG_HEAD + '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    starOff: SVG_HEAD + '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    starOn: '<svg class="ico" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    edit: SVG_HEAD + '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
    note: SVG_HEAD + '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    pin: SVG_HEAD + '<path d="M9 4h6l-1 7 3 3v2H7v-2l3-3-1-7z"/><line x1="12" y1="16" x2="12" y2="21"/></svg>',
    user: SVG_HEAD + '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    shield: SVG_HEAD + '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    box: SVG_HEAD + '<path d="M16.5 9.4 7.5 4.21"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
    folder: SVG_HEAD + '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    check: SVG_HEAD + '<polyline points="20 6 9 17 4 12"/></svg>',
    plus: SVG_HEAD + '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    trash: SVG_HEAD + '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    tag: SVG_HEAD + '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
    x: SVG_HEAD + '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    allList: SVG_HEAD + '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
    refresh: SVG_HEAD + '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
  };
  let archOpen = false; // 已归档区折叠状态
  const todoOpen = {}; // fullSid -> boolean，刷新时保留每张卡片的展开状态
  const planOpen = {}; // fullSid -> boolean，刷新时保留计划展开状态
  let lastMsg = null;
  let currentTab = 'sessions'; // 当前选中 tab
  let rcLoaded = false; // 额度 tab 是否已首次拉取
  let rcPollTimer = null; // 额度 tab 的 5 分钟静默轮询（刷当前选中的设备/全部）
  function rcStartPoll() { if (!rcPollTimer) rcPollTimer = setInterval(() => vscode.postMessage({ type: 'reclaudeRefresh' }), 300000); }
  function rcStopPoll() { if (rcPollTimer) { clearInterval(rcPollTimer); rcPollTimer = null; } }
  let allSkills = []; // 所有 skills
  let filteredSkills = []; // 过滤后的 skills
  let translationsFile = ''; // 翻译缓存文件绝对路径（由扩展下发）
  let customTags = []; // 用户自建标签名（有序）
  let tagMembers = {}; // 标签名 -> skill 名称数组
  let customMembers = []; // 手动纳入内置「自定义」的 skill 名称
  let activeFilter = 'all'; // 当前导航筛选：all | official | thirdparty | user | tag:<名称>
  let pickerTag = null; // 正在编辑成员的标签名（打开选择器时）；'__custom__' 表示内置自定义
  let pickerSelected = null; // Set<skillName>，选择器里已勾选集合
  let pickerLocked = null; // Set<skillName>，锁定（本地来源，不可取消）的行
  const skillExpanded = {}; // skillName -> boolean，记录每个 skill 的展开状态
  const skillEditingNote = {}; // skillName -> boolean，记录哪个 skill 正在编辑备注

  // Tab 切换
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const tabName = tab.getAttribute('data-tab');
      currentTab = tabName;
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('tab-' + tabName).classList.add('active');

      if (tabName === 'skills' && allSkills.length === 0) {
        // 首次切换到 skills 时请求数据
        vscode.postMessage({ type: 'getSkills' });
      }
      if (tabName === 'usage') {
        // 首次进入拉登录态/数据；再次进入时静默刷新一次。轮询由 renderReclaude 在拿到数据后开启
        if (!rcLoaded) {
          rcLoaded = true;
          vscode.postMessage({ type: 'reclaudeGetState' });
        } else {
          vscode.postMessage({ type: 'reclaudeRefresh' });
        }
      } else {
        rcStopPoll();
      }
    });
  });

  // 搜索 skills
  const skillSearch = document.getElementById('skillSearch');
  // 当前导航筛选下的基础集合（未叠加搜索词）
  function baseSkills() {
    if (activeFilter === 'all') return allSkills;
    if (activeFilter === 'user') {
      // 内置「自定义」= 本地来源 ∪ 手动纳入的成员
      const extra = new Set(customMembers);
      return allSkills.filter(s => s.source === 'user' || extra.has(s.name));
    }
    if (activeFilter === 'official' || activeFilter === 'thirdparty') {
      return allSkills.filter(s => s.source === activeFilter);
    }
    if (activeFilter.indexOf('tag:') === 0) {
      const tag = activeFilter.slice(4);
      const members = new Set(tagMembers[tag] || []);
      return allSkills.filter(s => members.has(s.name));
    }
    return allSkills;
  }
  function applySkillFilter() {
    const base = baseSkills();
    const query = (skillSearch.value || '').toLowerCase();
    if (!query) {
      filteredSkills = base;
    } else {
      filteredSkills = base.filter(s =>
        s.name.toLowerCase().includes(query) ||
        s.description.toLowerCase().includes(query) ||
        (s.translation && s.translation.toLowerCase().includes(query)) ||
        (s.userNote && s.userNote.toLowerCase().includes(query))
      );
    }
  }
  skillSearch.addEventListener('input', () => {
    applySkillFilter();
    renderSkills();
  });
  document.getElementById('pickerSearch').addEventListener('input', () => renderPicker());
  document.querySelector('.picker-x').innerHTML = ICON.x; // 关闭按钮图标
  function fmt(n){ if(n>=1e6) return (n/1e6).toFixed(2)+'M'; if(n>=1e3) return (n/1e3).toFixed(2)+'k'; return ''+n; }
  function ago(sec, now){
    const d = Math.max(0, now - sec);
    if (d < 60) return d + ' 秒前';
    if (d < 3600) return Math.floor(d/60) + ' 分钟前';
    if (d < 86400) return Math.floor(d/3600) + ' 小时前';
    return Math.floor(d/86400) + ' 天前';
  }
  function fmtTime(sec){
    return new Date(sec * 1000).toLocaleTimeString([], { hour12: false });
  }
  function color(pct){
    if (pct >= 90) return 'var(--vscode-charts-red, #f14c4c)';
    if (pct >= 70) return 'var(--vscode-charts-yellow, #cca700)';
    return 'var(--vscode-charts-green, #89d185)';
  }
  function esc(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
  function name(s){ return s.title ? esc(s.title) : (esc(s.sid.slice(0,8)) + ' (未命名)'); }
  function todoIcon(status){
    if (status === 'completed') return '✓';
    if (status === 'in_progress') return '●';
    return '○';
  }
  function todoClass(status){
    if (status === 'completed') return ' done';
    if (status === 'in_progress') return ' doing';
    return '';
  }
  function todoView(s){
    const todo = s.todo;
    if (!todo || !todo.total) return '';
    const open = !!todoOpen[s.fullSid];
    const doing = todo.todos.find(t => t.status === 'in_progress');
    const label = doing ? ' · ' + esc(doing.activeForm || doing.content) : '';
    const summary = todo.completed + '/' + todo.total + ' 已完成' +
      (todo.inProgress ? ' · ' + todo.inProgress + ' 进行中' : '') +
      (todo.pending ? ' · ' + todo.pending + ' 待处理' : '') + label;
    const list = open
      ? '<div class="todo-list">' + todo.todos.map(t =>
          '<div class="todo-item' + todoClass(t.status) + '">' +
            '<span class="todo-state">' + todoIcon(t.status) + '</span>' +
            '<div class="todo-text">' + esc(t.content) +
              (t.activeForm && t.activeForm !== t.content ? '<div class="todo-active">' + esc(t.activeForm) + '</div>' : '') +
            '</div>' +
          '</div>'
        ).join('') + '</div>'
      : '';
    return '<div class="todo">' +
      '<div class="todo-head" data-act="toggleTodo" data-sid="' + esc(s.fullSid) + '">' +
        '<span class="arrow' + (open?' open':'') + '">▶</span>' +
        '<span class="todo-summary">' + summary + '</span>' +
      '</div>' + list +
    '</div>';
  }
  function planView(s){
    const plan = s.plan;
    if (!plan || !plan.body) return '';
    const open = !!planOpen[s.fullSid];
    const planAddress = plan.planFilePath || (plan.source && plan.source.file ? plan.source.file + ':' + plan.source.line : '');
    const summary = 'Claude\\'s Plan' + (planAddress ? ' ' + planAddress : '') + ' · ' + plan.chars + ' 字';
    const body = open
      ? '<div class="plan-actions">' +
          '<button class="plan-copy" data-act="copyPlan" data-sid="' + esc(s.fullSid) + '">复制内容</button>' +
          '<button class="plan-copy" data-act="copyPlanSource" data-sid="' + esc(s.fullSid) + '">复制地址</button>' +
        '</div>' +
        '<div class="plan-body">' + esc(plan.body) + '</div>'
      : '';
    return '<div class="todo">' +
      '<div class="todo-head" data-act="togglePlan" data-sid="' + esc(s.fullSid) + '">' +
        '<span class="arrow' + (open?' open':'') + '">▶</span>' +
        '<span class="todo-summary">' + esc(summary) + '</span>' +
      '</div>' + body +
    '</div>';
  }
  function card(s, now, archived){
    const w = Math.min(100, s.pct);
    const cls = 'card' + (s.current?' current':'') + (s.overLimit?' over':'') + (archived?' arch':'');
    let flags = '';
    if (s.current) flags += '<span class="flag">当前</span>';
    if (s.awaiting) flags += '<span class="flag ask">待回答</span>';
    if (s.thinking) flags += '<span class="flag think">思考</span>';
    if (s.overLimit) flags += '<span class="flag warn">超出上下文</span>';
    // 复制为 Markdown：标题行右上角图标。
    flags += '<span class="iconbtn" data-act="export" data-sid="' + esc(s.fullSid) +
      '" title="复制为 Markdown（仅对话+思考）">⧉</span>';
    // 归档/还原：标题行右上角小图标，省掉整行按钮区。
    const act = archived ? 'unarchive' : 'archive';
    const icon = archived ? '↩' : '✕';
    const tip = archived ? '还原' : '归档';
    flags += '<span class="iconbtn" data-act="' + act + '" data-sid="' + esc(s.fullSid) +
      '" title="' + tip + '">' + icon + '</span>';
    return '<div class="' + cls + '" style="--ctx-bar-fill:' + color(s.pct) + ';--ctx-bar-width:' + w + '%">' +
      '<div class="session-heading"><div class="session-main">' + name(s) + '</div>' +
        '<div class="session-state">' + flags + '</div></div>' +
      '<div class="info-row">' +
        '<span class="info-model">' + esc(s.model) + '</span>' +
        '<span class="info-time">' + ago(s.ts, now) + ' · ' + fmtTime(s.ts) + '</span>' +
      '</div>' +
      '<div class="ctx-head">' +
        '<span class="ctx-pct" style="color:' + color(s.pct) + '">' + s.pct + '%</span>' +
        '<span class="ctx-tok"><b>' + fmt(s.tokens) + '</b> / ' + fmt(s.limit) + '</span>' +
      '</div>' +
      '<div class="bar"><div class="fill"></div></div>' +
      todoView(s) +
      planView(s) +
      '</div>';
  }
  function render(msg){
    lastMsg = msg;
    const head = document.getElementById('head');
    const list = document.getElementById('list');
    const arc = document.getElementById('archived');
    const all = (msg && msg.sessions) || [];
    const active = all.filter(s => !s.archived);
    const archived = all.filter(s => s.archived);
    if (active.length === 0 && archived.length === 0){
      head.innerHTML = '';
      list.innerHTML = '<div class="empty">未找到当前工作目录的活跃 Claude 会话。<br>在此目录用 Claude 对话一次后会自动出现。</div>';
      arc.innerHTML = '';
      return;
    }
    head.innerHTML = '<b>' + active.length + '</b> 个活跃会话 · ' + esc(msg.cwd);
    list.innerHTML = active.length
      ? active.map(s => card(s, msg.now, false)).join('')
      : '<div class="empty">当前无活跃会话（全部已归档）。</div>';
    if (archived.length){
      arc.innerHTML = '<div class="arctitle" id="arctoggle">' +
        '<span class="arrow' + (archOpen?' open':'') + '">▶</span> 已归档 (' + archived.length + ')</div>' +
        '<div id="arclist" style="display:' + (archOpen?'block':'none') + '">' +
        archived.map(s => card(s, msg.now, true)).join('') + '</div>';
    } else {
      arc.innerHTML = '';
    }
  }
  // 复制到剪贴板并给按钮一个短暂的 ✓ 反馈（okHtml/restoreHtml 为 HTML 片段，支持 SVG 图标）
  function copyWithFeedback(btn, text, okHtml, restoreHtml) {
    navigator.clipboard.writeText(text).then(() => {
      if (!btn) return;
      const prev = restoreHtml !== undefined ? restoreHtml : btn.innerHTML;
      btn.innerHTML = okHtml;
      setTimeout(() => { btn.innerHTML = prev; }, 1200);
    });
  }

  // 构造「翻译单个 skill」的提示词
  function buildTranslatePrompt(s) {
    return [
      '请把下面这个 Claude Code Skill 的描述翻译成简体中文，并写入翻译缓存文件，供 VSCode 扩展读取展示。',
      '',
      'Skill 名称: ' + s.name,
      'SKILL 文件: ' + s.path,
      '翻译缓存文件: ' + translationsFile,
      '',
      '原文 description:',
      s.description,
      '',
      '请按以下步骤操作:',
      '1. 把上面的 description 翻译成自然、准确的简体中文；命令、代码与专有名词（如 /command、MCP、skill 名、CLI 参数）保留原文不译。',
      '2. 读取「翻译缓存文件」——它是一个 JSON 对象，key 为 skill 名称，value 为中文翻译；若文件不存在则视为空对象 {}。',
      '3. 合并写回：把 key "' + s.name + '" 设为你的中文翻译，保留文件里其它已有条目，不要删除或改动它们。',
      '4. 以 UTF-8 编码、2 空格缩进写回该 JSON 文件（须为合法 JSON）。',
      '',
      '完成后无需多余说明。'
    ].join('\\n');
  }

  // 构造「批量翻译多个 skill」的提示词
  function buildBatchPrompt(list) {
    const lines = list.map(s => s.name + '\\t' + s.path);
    return [
      '请把下面这些 Claude Code Skill 的描述翻译成简体中文，并统一写入翻译缓存文件，供 VSCode 扩展读取展示。',
      '',
      '翻译缓存文件: ' + translationsFile,
      '',
      '需要翻译的 skills（共 ' + list.length + ' 个），每行格式为「名称<TAB>SKILL文件路径」:',
      lines.join('\\n'),
      '',
      '请按以下步骤操作:',
      '1. 依次读取每个 SKILL 文件，取出 frontmatter 里的 description 字段原文。',
      '2. 翻译成自然、准确的简体中文；命令、代码与专有名词（/command、MCP、skill 名、CLI 参数）保留原文不译。',
      '3. 读取翻译缓存文件（JSON 对象，key=skill 名称，value=中文翻译）；不存在则视为空对象 {}。',
      '4. 把每个 skill 的翻译按 key=名称 合并写回，保留其它已有条目，不要删除或改动。',
      '5. 以 UTF-8 编码、2 空格缩进写回合法 JSON。',
      '',
      '全部完成后无需多余说明。'
    ].join('\\n');
  }

  // Skills 卡片点击
  document.addEventListener('click', e => {
    // ---- 顶部导航 / 标签 / 选择器（均不在卡片内，需先单独处理）----
    // 删除标签的小 × （在 chip 内，需先于 navFilter 判断并阻止冒泡）
    const delTag = e.target.closest('[data-act="deleteTag"]');
    if (delTag) {
      vscode.postMessage({ type: 'deleteTag', tag: delTag.getAttribute('data-tag') });
      return;
    }
    const navChip = e.target.closest('[data-act="navFilter"]');
    if (navChip) {
      activeFilter = navChip.getAttribute('data-filter');
      renderNav();
      applySkillFilter();
      renderSkills();
      return;
    }
    if (e.target.closest('[data-act="createTag"]')) {
      vscode.postMessage({ type: 'createTag' });
      return;
    }
    const refreshBtn = e.target.closest('[data-act="refreshSkills"]');
    if (refreshBtn) {
      vscode.postMessage({ type: 'refreshSkills' }); // 后端重新扫描目录并弹提示
      refreshBtn.classList.add('spin');
      setTimeout(() => refreshBtn.classList.remove('spin'), 700);
      return;
    }
    const manageBtn = e.target.closest('[data-act="managePicker"]');
    if (manageBtn) {
      openPicker(manageBtn.getAttribute('data-tag'));
      return;
    }
    // 选择器内部
    if (e.target.closest('[data-act="pickerClose"]')) { closePicker(); return; }
    if (e.target.closest('[data-act="pickerSave"]')) {
      if (pickerTag !== null) {
        // 锁定项（本地来源）不写入手动成员，由来源自动归入
        const members = [...pickerSelected].filter(n => !(pickerLocked && pickerLocked.has(n)));
        vscode.postMessage({ type: 'setTagMembers', tag: pickerTag, members });
      }
      closePicker();
      return;
    }
    const pickRow = e.target.closest('[data-act="pickToggle"]');
    if (pickRow) {
      const nm = pickRow.getAttribute('data-name');
      if (pickerLocked && pickerLocked.has(nm)) return; // 本地来源，锁定不可取消
      if (pickerSelected.has(nm)) pickerSelected.delete(nm);
      else pickerSelected.add(nm);
      renderPicker();
      return;
    }
    // 「翻译全部未翻译」按钮（位于工具栏，不在卡片内，需先单独处理）
    const translateAllBtn = e.target.closest('[data-act="translateAll"]');
    if (translateAllBtn) {
      const pending = filteredSkills.filter(s => !s.translation);
      if (pending.length) {
        copyWithFeedback(translateAllBtn, buildBatchPrompt(pending), ICON.check + ' 已复制，发给 Agent 即可');
      }
      return;
    }
    // Skills 卡片点击
    const skillCard = e.target.closest('.skill-card');
    if (skillCard) {
      const skillName = skillCard.getAttribute('data-name');
      const btn = e.target.closest('[data-act]');
      const act = btn && btn.getAttribute('data-act');
      const interactiveSkillTarget = e.target.closest(
        '.skill-note-editor, input, textarea, select, button, a, [contenteditable="true"]'
      );

      if (act === 'copyCmd') {
        const cmd = '/' + skillName;
        navigator.clipboard.writeText(cmd).then(() => {
          btn.innerHTML = ICON.check;
          setTimeout(() => { btn.innerHTML = ICON.copy; }, 1000);
        });
        return;
      } else if (act === 'translate') {
        const skill = allSkills.find(s => s.name === skillName);
        if (skill) {
          copyWithFeedback(btn, buildTranslatePrompt(skill), ICON.check, ICON.globe);
        }
        return;
      } else if (act === 'togglePin') {
        vscode.postMessage({ type: 'togglePin', skillName });
        return;
      } else if (act === 'edit') {
        const skill = allSkills.find(s => s.name === skillName);
        if (skill && !skill.isOfficial) {
          vscode.postMessage({ type: 'editSkill', skillName });
        }
        return;
      } else if (act === 'addNote') {
        skillEditingNote[skillName] = true;
        renderSkills();
        // 自动聚焦输入框
        setTimeout(() => {
          const input = document.querySelector('.skill-note-input[data-skill="' + skillName + '"]');
          if (input) input.focus();
        }, 0);
        return;
      } else if (act === 'editNoteInline') {
        const targetSkill = e.target.getAttribute('data-skill');
        if (targetSkill) {
          skillEditingNote[targetSkill] = true;
          renderSkills();
          setTimeout(() => {
            const input = document.querySelector('.skill-note-input[data-skill="' + targetSkill + '"]');
            if (input) input.focus();
          }, 0);
        }
        return;
      } else if (act === 'saveNote') {
        const targetSkill = e.target.getAttribute('data-skill');
        const input = document.querySelector('.skill-note-input[data-skill="' + targetSkill + '"]');
        if (input && targetSkill) {
          const note = input.value.trim();
          vscode.postMessage({ type: 'updateNote', skillName: targetSkill, note });
          delete skillEditingNote[targetSkill];
        }
        return;
      } else if (act === 'cancelNote') {
        const targetSkill = e.target.getAttribute('data-skill');
        if (targetSkill) {
          delete skillEditingNote[targetSkill];
          renderSkills();
        }
        return;
      } else if (!act) {
        if (interactiveSkillTarget) {
          return;
        }
        // 点击卡片本身（非按钮）：切换展开/折叠
        skillExpanded[skillName] = !skillExpanded[skillName];
        renderSkills();
        return;
      }
    }

    // 会话相关事件
    const t = e.target;
    if (t.id === 'arctoggle' || (t.parentElement && t.parentElement.id === 'arctoggle')){
      archOpen = !archOpen;
      render(lastMsg);
      return;
    }
    const target = t.closest ? t.closest('[data-act]') : t;
    const act = target && target.getAttribute && target.getAttribute('data-act');
    if (act === 'toggleTodo') {
      const sid = target.getAttribute('data-sid');
      todoOpen[sid] = !todoOpen[sid];
      render(lastMsg);
      return;
    }
    if (act === 'togglePlan') {
      const sid = target.getAttribute('data-sid');
      planOpen[sid] = !planOpen[sid];
      render(lastMsg);
      return;
    }
    if (act === 'copyPlan' || act === 'copyPlanSource') {
      vscode.postMessage({ type: act, sid: target.getAttribute('data-sid') });
      return;
    }
    if (act === 'archive' || act === 'unarchive' || act === 'export'){
      vscode.postMessage({ type: act, sid: target.getAttribute('data-sid') });
    }
  });
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.getAttribute && t.getAttribute('data-act') === 'setLimit'){
      vscode.postMessage({ type: 'setLimit', sid: t.getAttribute('data-sid'), limit: Number(t.value) });
    }
  });

  // 备注输入框键盘事件
  document.addEventListener('keydown', e => {
    const input = e.target;
    if (input && input.classList && input.classList.contains('skill-note-input')) {
      if (e.key === 'Enter') {
        e.preventDefault();
        const skillName = input.getAttribute('data-skill');
        const note = input.value.trim();
        vscode.postMessage({ type: 'updateNote', skillName, note });
        delete skillEditingNote[skillName];
      } else if (e.key === 'Escape') {
        e.preventDefault();
        const skillName = input.getAttribute('data-skill');
        delete skillEditingNote[skillName];
        renderSkills();
      }
    }
  });

  // ================= 额度 tab =================
  function rcEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  }
  function rcShow(which) {
    ['rcLogin','rcLoading','rcError','rcData'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = (id === which) ? '' : 'none';
    });
  }
  function renderReclaude(state) {
    if (!state) return;
    // 只在额度 tab 且已有数据时轮询；登录/加载/出错时停
    if (state.status === 'ok' && currentTab === 'usage') rcStartPoll(); else rcStopPoll();
    if (state.status === 'loading') { rcShow('rcLoading'); return; }
    if (state.status === 'needLogin') {
      rcShow('rcLogin');
      const msg = document.getElementById('rcLoginMsg');
      if (state.message) { msg.textContent = state.message; msg.style.display = ''; }
      else { msg.style.display = 'none'; }
      if (state.email) document.getElementById('rcEmail').value = state.email;
      const btn = document.getElementById('rcLoginBtn');
      btn.disabled = false; btn.textContent = '登录';
      return;
    }
    if (state.status === 'error') {
      rcShow('rcError');
      document.getElementById('rcErrorMsg').textContent = state.message || '出错了';
      return;
    }
    if (state.status === 'ok') { rcShow('rcData'); renderUsage(state.vm); return; }
  }
  function renderUsage(vm) {
    // 设备下拉
    const dsel = document.getElementById('rcDevice');
    const devs = vm.devices || [{ id: 0, label: '全部设备' }];
    dsel.innerHTML = devs.map(d =>
      '<option value="' + d.id + '">' + rcEsc(d.label) + '</option>'
    ).join('');
    dsel.value = String(vm.selectedDeviceId || 0);
    // 拼车类型：高亮当前，提示单台上限
    const size = vm.carpoolSize === 2 ? 2 : 4;
    document.querySelectorAll('#rcCarpool button').forEach(b =>
      b.classList.toggle('active', parseInt(b.getAttribute('data-size'), 10) === size));
    document.getElementById('rcCarpoolHint').textContent = '单台上限 $' + (2000 / size);
    // 周额度进度
    const w = vm.weekly || { percent: 0, percentLabel: '0%', usedLabel: '$0', quotaLabel: '$2000' };
    document.getElementById('rcWeeklyPct').textContent = w.percentLabel;
    document.getElementById('rcWeeklyUsed').textContent = w.usedLabel;
    document.getElementById('rcWeeklyQuota').textContent = w.quotaLabel;
    const fill = document.getElementById('rcWeeklyFill');
    // 有花费但占比极小时给一条可见的细缝，避免进度条看着是空的
    const wpct = (w.percent || 0) > 0 ? Math.max(1.5, Math.min(100, w.percent)) : 0;
    fill.style.width = wpct + '%';
    fill.style.background = (w.percent >= 90) ? '#f85149' : (w.percent >= 70) ? '#d29922' : '#3fb950';
    // 每台设备明细（仅「全部设备」时）：每台显示自己的周额度% + 花费，可点击切到单台
    const box = document.getElementById('rcDevUsage');
    const du = vm.deviceUsage || [];
    if (du.length && (vm.selectedDeviceId || 0) === 0) {
      box.innerHTML = '<div class="rc-devusage-title">每台设备 · 本账单周</div>' + du.map(d =>
        '<div class="rc-devrow" title="' + rcEsc(d.name) + '">'
        + '<div class="rc-devrow-top"><span class="rc-devrow-name">' + rcEsc(d.name) + '</span><span class="rc-devrow-pct">' + rcEsc(d.percentLabel) + '</span></div>'
        + '<div class="rc-devrow-bot"><span class="rc-devrow-bar"><i style="width:' + (d.barPct || 0) + '%"></i></span><span class="rc-devrow-usd">' + rcEsc(d.usd) + '</span></div>'
        + '</div>'
      ).join('');
      box.style.display = '';
    } else {
      box.innerHTML = '';
      box.style.display = 'none';
    }
    document.getElementById('rcHeroUpdated').textContent = '更新于 ' + vm.updatedAt + (vm.resetLabel ? ' · ' + vm.resetLabel : '');
  }
  function rcDoLogin() {
    const email = document.getElementById('rcEmail').value.trim();
    const password = document.getElementById('rcPassword').value;
    const btn = document.getElementById('rcLoginBtn');
    btn.disabled = true; btn.textContent = '登录中…';
    vscode.postMessage({ type: 'reclaudeLogin', email, password });
  }
  document.getElementById('rcLoginBtn').addEventListener('click', rcDoLogin);
  document.getElementById('rcPassword').addEventListener('keydown', e => { if (e.key === 'Enter') rcDoLogin(); });
  document.getElementById('rcEmail').addEventListener('keydown', e => { if (e.key === 'Enter') document.getElementById('rcPassword').focus(); });
  document.getElementById('rcDevice').addEventListener('change', e => {
    vscode.postMessage({ type: 'reclaudeSetDevice', deviceId: parseInt(e.target.value, 10) || 0 });
  });
  // 切换拼车类型
  document.getElementById('rcCarpool').addEventListener('click', e => {
    const btn = e.target.closest('button[data-size]');
    if (!btn) return;
    vscode.postMessage({ type: 'reclaudeSetCarpool', size: parseInt(btn.getAttribute('data-size'), 10) || 4 });
  });
  document.getElementById('rcRefreshBtn').addEventListener('click', () => vscode.postMessage({ type: 'reclaudeRefresh' }));
  document.getElementById('rcLogoutBtn').addEventListener('click', () => vscode.postMessage({ type: 'reclaudeLogout' }));
  document.getElementById('rcRetryBtn').addEventListener('click', () => vscode.postMessage({ type: 'reclaudeRefresh' }));
  document.getElementById('rcReloginBtn').addEventListener('click', () => vscode.postMessage({ type: 'reclaudeLogout' }));

  window.addEventListener('message', e => {
    if (e.data.type === 'skillsData') {
      allSkills = e.data.skills || [];
      if (typeof e.data.translationsFile === 'string') {
        translationsFile = e.data.translationsFile;
      }
      customTags = e.data.customTags || [];
      tagMembers = e.data.tagMembers || {};
      customMembers = e.data.customMembers || [];
      // 新建标签后聚焦到它
      if (e.data.focusTag) {
        activeFilter = 'tag:' + e.data.focusTag;
      }
      // 当前选中的标签若已被删除，回退到「全部」
      if (activeFilter.indexOf('tag:') === 0 && customTags.indexOf(activeFilter.slice(4)) < 0) {
        activeFilter = 'all';
      }
      // 选择器开着时同步刷新其列表（__custom__ 为内置自定义，非用户标签）
      if (pickerTag !== null) {
        if (pickerTag !== '__custom__' && customTags.indexOf(pickerTag) < 0) closePicker();
        else renderPicker();
      }
      renderNav();
      applySkillFilter(); // 保留当前搜索词，自动刷新时不丢过滤
      renderSkills();
    } else if (e.data.type === 'reclaudeState') {
      renderReclaude(e.data.state);
    } else {
      render(e.data);
    }
  });

  // 渲染顶部类型标签导航栏（内置来源筛选 + 用户自建标签 + 新建按钮）
  function renderNav() {
    const nav = document.getElementById('skillNav');
    if (!nav) return;
    const chips = [
      { f: 'all', label: '全部', icon: ICON.allList },
      { f: 'official', label: '官方', icon: ICON.shield },
      { f: 'thirdparty', label: '第三方', icon: ICON.box },
      { f: 'user', label: '自定义', icon: ICON.user },
    ];
    let html = '';
    for (const c of chips) {
      html += '<button class="nav-chip' + (activeFilter === c.f ? ' active' : '') + '" data-act="navFilter" data-filter="' + c.f + '">' +
        c.icon + '<span>' + c.label + '</span></button>';
    }
    for (const t of customTags) {
      const f = 'tag:' + t;
      const on = activeFilter === f;
      html += '<button class="nav-chip tagchip' + (on ? ' active' : '') + '" data-act="navFilter" data-filter="' + esc(f) + '">' +
        ICON.tag + '<span>' + esc(t) + '</span>' +
        '<span class="nav-chip-del" data-act="deleteTag" data-tag="' + esc(t) + '" title="删除标签">' + ICON.x + '</span>' +
        '</button>';
    }
    html += '<button class="nav-chip nav-add" data-act="createTag" title="新建自定义标签">' + ICON.plus + '</button>';
    html += '<button class="nav-chip nav-refresh" data-act="refreshSkills" title="刷新（安装新 Skill 后点此重新扫描）">' + ICON.refresh + '</button>';
    nav.innerHTML = html;
  }

  // 渲染 skills 列表
  function renderSkills() {
    const container = document.getElementById('skillList');
    const stats = document.getElementById('skillStats');
    const toolbar = document.getElementById('skillToolbar');
    const isTag = activeFilter.indexOf('tag:') === 0;
    const curTag = isTag ? activeFilter.slice(4) : null;

    // 统计（基于当前筛选后的集合）
    const translatedCount = filteredSkills.filter(s => s.translation).length;
    let statLabel;
    if (isTag) statLabel = '标签「' + esc(curTag) + '」· ' + filteredSkills.length + ' 个 Skill';
    else if (activeFilter === 'official') statLabel = '官方 · ' + filteredSkills.length + ' 个';
    else if (activeFilter === 'thirdparty') statLabel = '第三方 · ' + filteredSkills.length + ' 个';
    else if (activeFilter === 'user') statLabel = '自定义 · ' + filteredSkills.length + ' 个';
    else statLabel = '<b>' + filteredSkills.length + '</b> 个 Skill · ' +
      allSkills.filter(s => s.source === 'user').length + ' 自定义 · ' +
      allSkills.filter(s => s.source === 'official').length + ' 官方 · ' +
      allSkills.filter(s => s.source === 'thirdparty').length + ' 第三方';
    stats.innerHTML = statLabel + (translatedCount ? ' · ' + translatedCount + ' 已译' : '');

    // 可手动管理成员的视图：用户标签，或内置「自定义」
    const canManage = isTag || activeFilter === 'user';
    const manageTag = isTag ? curTag : '__custom__';
    const manageLabel = isTag ? '添加 / 管理该标签的 Skill' : '添加 / 管理「自定义」的 Skill';

    // 工具栏：可管理视图显示「添加/管理成员」；其它视图显示批量翻译按钮
    if (toolbar) {
      if (canManage) {
        toolbar.innerHTML = '<button class="skill-tag-add" data-act="managePicker" data-tag="' + esc(manageTag) + '">' +
          ICON.plus + '<span>' + manageLabel + '</span></button>';
      } else {
        const pending = filteredSkills.length - translatedCount;
        toolbar.innerHTML = pending
          ? '<button class="skill-translate-all" data-act="translateAll" title="复制批量翻译指令，粘贴给 Agent 执行">' + ICON.globe + '<span>复制翻译指令（' + pending + ' 个未译）</span></button>'
          : (filteredSkills.length ? '<span class="skill-translate-done">' + ICON.check + ' 已全部翻译</span>' : '');
      }
    }

    // 空态（按上下文给不同提示）
    if (filteredSkills.length === 0) {
      const q = (skillSearch.value || '').trim();
      let msg;
      if (q) msg = '未找到匹配「' + esc(q) + '」的 Skill';
      else if (isTag) msg = '标签「' + esc(curTag) + '」还没有 Skill。<br>点击上方按钮把已有 Skill 加进来。';
      else if (activeFilter === 'user') msg = '「自定义」暂无 Skill。<br>你写在 ~/.claude/skills/ 的本地 Skill 会自动出现在这里；<br>也可点击上方按钮，把官方 / 第三方的 Skill 纳入自定义。';
      else msg = '暂无 Skill';
      container.innerHTML = '<div class="empty-skills">' + msg + '</div>';
      return;
    }

    // 「全部」视图按来源分组；其它视图（来源筛选 / 标签）平铺
    if (activeFilter === 'all') {
      const groups = [
        { key: 'user', label: '自定义', icon: ICON.user },
        { key: 'official', label: '官方', icon: ICON.shield },
        { key: 'thirdparty', label: '第三方', icon: ICON.box },
      ];
      let html = '';
      for (const g of groups) {
        const items = filteredSkills.filter(s => s.source === g.key);
        if (!items.length) continue;
        html += '<div class="skill-group-title">' + g.icon + '<span>' + g.label + '</span>' +
          '<span class="skill-group-count">' + items.length + '</span></div>' +
          items.map(skill => skillCard(skill)).join('');
      }
      container.innerHTML = html;
    } else {
      container.innerHTML = filteredSkills.map(skill => skillCard(skill)).join('');
    }
  }

  // ===== 成员选择器（picker）：用户标签 或 内置「自定义」(__custom__) =====
  function openPicker(tag) {
    pickerTag = tag;
    pickerLocked = new Set();
    if (tag === '__custom__') {
      // 本地来源 skill 天然属于「自定义」，锁定预勾选、不可取消
      allSkills.forEach(s => { if (s.source === 'user') pickerLocked.add(s.name); });
      pickerSelected = new Set(customMembers);
      pickerLocked.forEach(n => pickerSelected.add(n));
    } else {
      pickerSelected = new Set(tagMembers[tag] || []);
    }
    document.getElementById('pickerSearch').value = '';
    document.getElementById('skillPicker').style.display = 'flex';
    renderPicker();
    setTimeout(() => { const i = document.getElementById('pickerSearch'); if (i) i.focus(); }, 0);
  }
  function closePicker() {
    pickerTag = null;
    pickerSelected = null;
    pickerLocked = null;
    document.getElementById('skillPicker').style.display = 'none';
  }
  function renderPicker() {
    if (pickerTag === null) return;
    const isCustom = pickerTag === '__custom__';
    document.getElementById('pickerTitle').textContent = isCustom
      ? '管理「自定义」的 Skill'
      : '管理标签「' + pickerTag + '」的 Skill';
    const q = (document.getElementById('pickerSearch').value || '').toLowerCase();
    const list = allSkills.filter(s => !q ||
      s.name.toLowerCase().includes(q) ||
      (s.translation && s.translation.toLowerCase().includes(q)) ||
      s.description.toLowerCase().includes(q));
    const srcLabel = { user: '自定义', official: '官方', thirdparty: '第三方' };
    document.getElementById('pickerList').innerHTML = list.map(s => {
      const on = pickerSelected.has(s.name);
      const locked = pickerLocked && pickerLocked.has(s.name);
      const desc = s.translation ? s.translation : s.description;
      return '<div class="pick-row' + (on ? ' on' : '') + (locked ? ' locked' : '') + '" data-act="pickToggle" data-name="' + esc(s.name) + '"' +
        (locked ? ' title="本地来源，自动属于自定义"' : '') + '>' +
        '<span class="pick-box">' + (on ? ICON.check : '') + '</span>' +
        '<span class="pick-info"><span class="pick-name">' + esc(s.name) +
          '<span class="pick-src">' + (srcLabel[s.source] || '') + (locked ? ' · 自动' : '') + '</span></span>' +
          '<span class="pick-desc">' + esc(desc) + '</span></span>' +
      '</div>';
    }).join('') || '<div class="empty-skills">无匹配 Skill</div>';
    document.getElementById('pickerCount').textContent = '已选 ' + pickerSelected.size + ' 个';
  }

  function skillCard(s) {
    const badges = [];
    if (s.pinned) badges.push('<span class="skill-badge pinned">' + ICON.pin + '置顶</span>');
    if (s.source === 'official') {
      badges.push('<span class="skill-badge official">' + ICON.shield + '官方</span>');
    } else if (s.source === 'thirdparty') {
      badges.push('<span class="skill-badge thirdparty">' + ICON.box + '第三方</span>');
    } else {
      badges.push('<span class="skill-badge user">' + ICON.user + '自定义</span>');
    }
    if (s.translation) badges.push('<span class="skill-badge translated">' + ICON.globe + '已译</span>');
    const badgeHtml = badges.length ? '<div class="skill-badges">' + badges.join('') + '</div>' : '';

    // 备注区域：如果正在编辑则显示编辑器，否则显示备注内容
    let noteHtml = '';
    if (skillEditingNote[s.name]) {
      noteHtml = '<div class="skill-note-editor">' +
        '<input type="text" class="skill-note-input" data-skill="' + esc(s.name) + '" value="' + esc(s.userNote || '') + '" placeholder="输入备注（留空删除）">' +
        '<div class="skill-note-actions">' +
          '<button class="skill-note-btn save" data-act="saveNote" data-skill="' + esc(s.name) + '">保存</button>' +
          '<button class="skill-note-btn cancel" data-act="cancelNote" data-skill="' + esc(s.name) + '">取消</button>' +
        '</div>' +
      '</div>';
    } else if (s.userNote) {
      noteHtml = '<div class="skill-note" data-act="editNoteInline" data-skill="' + esc(s.name) + '">' + ICON.note + '<span>' + esc(s.userNote) + '</span></div>';
    }

    const expanded = !!skillExpanded[s.name];
    const expandedClass = expanded ? ' expanded' : '';

    // 描述：有翻译则优先展示中文
    const descText = s.translation ? s.translation : s.description;

    // 详细信息（仅展开时显示）：路径 +（若已翻译）英文原文
    const origHtml = s.translation
      ? '<div class="skill-orig"><span class="skill-orig-label">原文</span>' + esc(s.description) + '</div>'
      : '';
    const detailHtml = '<div class="skill-detail">' +
      origHtml +
      '<div class="skill-path">' + ICON.folder + '<span>' + esc(s.path) + '</span></div>' +
    '</div>';

    const translateTitle = s.translation ? '重新复制翻译指令（发给 Agent）' : '复制翻译指令（发给 Agent）';

    return '<div class="skill-card' + (s.pinned ? ' pinned' : '') + expandedClass + '" data-name="' + esc(s.name) + '" data-expanded="' + expanded + '">' +
      '<div class="skill-header">' +
        '<div class="skill-name">' + esc(s.name) + '</div>' +
        '<div class="skill-actions">' +
          '<button class="skill-btn" data-act="copyCmd" title="复制调用命令">' + ICON.copy + '</button>' +
          '<button class="skill-btn' + (s.translation ? ' translated' : '') + '" data-act="translate" title="' + translateTitle + '">' + ICON.globe + '</button>' +
          '<button class="skill-btn' + (s.pinned ? ' active' : '') + '" data-act="togglePin" title="' + (s.pinned ? '取消置顶' : '置顶') + '">' +
            (s.pinned ? ICON.starOn : ICON.starOff) +
          '</button>' +
          (s.isOfficial ? '' : '<button class="skill-btn" data-act="edit" title="编辑">' + ICON.edit + '</button>') +
          '<button class="skill-btn" data-act="addNote" title="添加/编辑备注">' + ICON.note + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="skill-desc">' + esc(descText) + '</div>' +
      badgeHtml + noteHtml + detailHtml +
    '</div>';
  }
</script>
</body>
</html>`;
  }
}


function setupForWorkspace(): void {
  if (watcher) {
    watcher.close();
    watcher = undefined;
  }

  const cwd = currentWorkspaceCwd();
  if (!cwd) {
    watchedDir = undefined;
    render(undefined);
    return;
  }

  const dir = findProjectDir(cwd);
  watchedDir = dir;

  // 事件驱动：监听 projects 子目录，任意 jsonl 写入即刷新（Claude 回复后追加写）。
  // Claude 流式写入时一秒可触发多次，用 300ms 防抖合并，避免连刷。
  if (dir) {
    try {
      watcher = fs.watch(dir, () => {
        if (watchDebounce) {
          clearTimeout(watchDebounce);
        }
        watchDebounce = setTimeout(() => {
          watchDebounce = undefined;
          refresh();
        }, 300);
      });
    } catch (e) {
      console.error('[ClaudeContextMonitor] fs.watch 失败，依赖轮询兜底:', e);
    }
  }

  refresh();
}

// 监听 ~/.claude 目录，当 skill-translations.json 被 Agent 写入时，自动向面板重推 skills。
// 监听目录（而非文件本身）：文件可能尚不存在，且写入常表现为 rename/replace。
function watchTranslations(context: vscode.ExtensionContext): void {
  try {
    translationWatcher = fs.watch(claudeDir(), (_event, filename) => {
      if (filename && filename.toString() !== 'skill-translations.json') {
        return;
      }
      if (translationDebounce) {
        clearTimeout(translationDebounce);
      }
      translationDebounce = setTimeout(() => {
        panelProvider?.postSkills();
      }, 300);
    });
    context.subscriptions.push({ dispose: () => translationWatcher?.close() });
  } catch (_e) {
    // 无法监听：用户切到 Skills tab 或触发刷新时仍会重新读取翻译
  }
}

export function activate(context: vscode.ExtensionContext): void {
  // 载入持久化的归档集合与每会话上限覆盖。
  storage = context.globalState;
  archivedSessions = new Set(storage.get<string[]>('archivedSessions', []));
  limitOverrides = storage.get<Record<string, number>>('limitOverrides', {});
  skillNotes = storage.get<Record<string, string>>('skillNotes', {});
  pinnedSkills = new Set(storage.get<string[]>('pinnedSkills', []));
  customTags = storage.get<string[]>('customTags', []);
  tagMembers = storage.get<Record<string, string[]>>('tagMembers', {});
  customMembers = storage.get<string[]>('customMembers', []);

  reclaudeSession = new ReclaudeSession(context.secrets, context.globalState);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'claudeContextMonitor.openPanel'; // 点击打开活动栏会话面板
  context.subscriptions.push(statusBarItem);

  // 会话面板：活动栏入口保留；资源管理器入口作为 Cursor 隐藏活动栏时的兜底。
  panelProvider = new PanelProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeMonitor.panel', panelProvider)
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeMonitor.explorerPanel', panelProvider)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('claudeContextMonitor.openPanel', () => {
      // 优先打开资源管理器兜底面板；活动栏入口存在时也尝试聚焦。
      vscode.commands.executeCommand('claudeMonitor.explorerPanel.focus');
      vscode.commands.executeCommand('claudeMonitor.panel.focus');
    })
  );

  setupForWorkspace();
  watchTranslations(context);

  const cfg = vscode.workspace.getConfiguration('claudeContextMonitor');
  const intervalSec = Math.max(1, cfg.get<number>('pollIntervalSeconds', 5));
  pollTimer = setInterval(() => {
    // 工作目录会话可能在插件启动后才首次产生（watchedDir 原本为空），轮询时重试定位。
    if (!watchedDir) {
      setupForWorkspace();
    } else {
      refresh();
    }
  }, intervalSec * 1000);

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => setupForWorkspace())
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeContextMonitor.displayMode')) {
        refresh();
      }
      if (e.affectsConfiguration('claudeContextMonitor.pollIntervalSeconds')) {
        if (pollTimer) {
          clearInterval(pollTimer);
        }
        const sec = Math.max(
          1,
          vscode.workspace
            .getConfiguration('claudeContextMonitor')
            .get<number>('pollIntervalSeconds', 5)
        );
        pollTimer = setInterval(() => {
          if (!watchedDir) {
            setupForWorkspace();
          } else {
            refresh();
          }
        }, sec * 1000);
      }
    })
  );
}

export function deactivate(): void {
  if (watcher) {
    watcher.close();
    watcher = undefined;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
  if (watchDebounce) {
    clearTimeout(watchDebounce);
    watchDebounce = undefined;
  }
  parseCache.clear();
}
