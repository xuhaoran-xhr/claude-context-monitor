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

let statusBarItem: vscode.StatusBarItem;
let watcher: fs.FSWatcher | undefined;
let pollTimer: NodeJS.Timeout | undefined;
let watchDebounce: NodeJS.Timeout | undefined; // fs.watch 高频回调防抖
let watchedDir: string | undefined; // 当前监听的 projects 子目录
let panelProvider: PanelProvider | undefined; // 会话面板（活动栏 + 资源管理器兜底）
// transcript 解析结果缓存：key=文件路径，按 mtimeMs 失效。多数 refresh 时文件未变，直接命中缓存，避免重复全量解析大文件。
const parseCache = new Map<string, { mtimeMs: number; result: ParsedTranscript | undefined }>();
// 持久化状态（globalState 镜像，activate 时载入）。
let archivedSessions: Set<string> = new Set(); // 已归档的完整 sessionId
let limitOverrides: Record<string, number> = {}; // 每会话上下文上限覆盖：fullSid -> 200000|1000000
let storage: vscode.Memento | undefined; // context.globalState
let skillNotes: Record<string, string> = {}; // skill 名称 -> 用户备注
let pinnedSkills: Set<string> = new Set(); // 已置顶的 skill 名称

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
  isOfficial: boolean; // 是否官方 skill
  path: string; // 文件路径
  userNote?: string; // 用户自定义备注
  pinned?: boolean; // 是否置顶
}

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

  // 读取官方 skills（从 plugins cache）
  try {
    const pluginsDir = path.join(claudeDir(), 'plugins', 'cache', 'claude-plugins-official');
    if (fs.existsSync(pluginsDir)) {
      const pluginDirs = fs.readdirSync(pluginsDir);
      for (const pluginDir of pluginDirs) {
        const skillsRoot = path.join(pluginsDir, pluginDir, 'skills');
        if (fs.existsSync(skillsRoot)) {
          const officialDirs = fs.readdirSync(skillsRoot);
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
      }
    }
  } catch (_e) {
    // 读取官方 skills 失败，仅显示用户自定义
  }

  // 排序：置顶 > 用户自定义 > 官方；名称字母序
  skills.sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (a.isOfficial !== b.isOfficial) {
      return a.isOfficial ? 1 : -1;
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
    }) => {
      if (msg.type === 'getSkills') {
        // 获取 skills 列表
        const skills = readSkills();
        view.webview.postMessage({ type: 'skillsData', skills });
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
        // 重新发送更新后的 skills 数据
        const updatedSkills = readSkills();
        view.webview.postMessage({ type: 'skillsData', skills: updatedSkills });
        return;
      }
      if (msg.type === 'togglePin' && msg.skillName) {
        if (pinnedSkills.has(msg.skillName)) {
          pinnedSkills.delete(msg.skillName);
        } else {
          pinnedSkills.add(msg.skillName);
        }
        persistPinnedSkills();
        const skills = readSkills();
        view.webview.postMessage({ type: 'skillsData', skills });
        return;
      }
      if (msg.type === 'editSkill' && msg.skillName) {
        // 打开用户 skill 文件进行编辑
        const skills = readSkills();
        const skill = skills.find((s) => s.name === msg.skillName && !s.isOfficial);
        if (skill) {
          const uri = vscode.Uri.file(skill.path);
          vscode.window.showTextDocument(uri, { preview: false });
        }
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
    font-size: 12px;
    padding: 2px 5px;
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
    font-family: var(--vscode-editor-font-family, monospace);
    word-break: break-all;
    opacity: 0.7;
  }
  .skill-note {
    font-size: 11px;
    color: var(--vscode-charts-blue, #3794ff);
    font-style: italic;
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.12));
    cursor: pointer;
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
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 9px;
    white-space: nowrap;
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
  .empty-skills {
    color: var(--vscode-descriptionForeground);
    padding: 16px 4px;
    line-height: 1.6;
    text-align: center;
  }
</style>
</head>
<body>
  <div class="tabs">
    <div class="tab active" data-tab="sessions">
      <span class="tab-icon">💬</span>
      <span>会话</span>
    </div>
    <div class="tab" data-tab="skills">
      <span class="tab-icon">⚡</span>
      <span>Skills</span>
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
      <div class="search-box">
        <div class="skill-stats" id="skillStats"></div>
        <input type="text" class="search-input" id="skillSearch" placeholder="搜索 Skill 名称或备注...">
      </div>
      <div id="skillList"></div>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let archOpen = false; // 已归档区折叠状态
  const todoOpen = {}; // fullSid -> boolean，刷新时保留每张卡片的展开状态
  const planOpen = {}; // fullSid -> boolean，刷新时保留计划展开状态
  let lastMsg = null;
  let currentTab = 'sessions'; // 当前选中 tab
  let allSkills = []; // 所有 skills
  let filteredSkills = []; // 过滤后的 skills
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
    });
  });

  // 搜索 skills
  const skillSearch = document.getElementById('skillSearch');
  skillSearch.addEventListener('input', (e) => {
    const query = e.target.value.toLowerCase();
    if (!query) {
      filteredSkills = allSkills;
    } else {
      filteredSkills = allSkills.filter(s =>
        s.name.toLowerCase().includes(query) ||
        s.description.toLowerCase().includes(query) ||
        (s.userNote && s.userNote.toLowerCase().includes(query))
      );
    }
    renderSkills();
  });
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
  // Skills 卡片点击
  document.addEventListener('click', e => {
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
          btn.textContent = '✓';
          setTimeout(() => { btn.textContent = '📋'; }, 1000);
        });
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

  window.addEventListener('message', e => {
    if (e.data.type === 'skillsData') {
      allSkills = e.data.skills || [];
      filteredSkills = allSkills;
      renderSkills();
    } else {
      render(e.data);
    }
  });

  // 渲染 skills 列表
  function renderSkills() {
    const container = document.getElementById('skillList');
    const stats = document.getElementById('skillStats');
    if (filteredSkills.length === 0) {
      container.innerHTML = '<div class="empty-skills">暂无 Skill 或未找到匹配结果</div>';
      stats.innerHTML = '';
      return;
    }
    const userCount = filteredSkills.filter(s => !s.isOfficial).length;
    const officialCount = filteredSkills.filter(s => s.isOfficial).length;
    const pinnedCount = filteredSkills.filter(s => s.pinned).length;
    stats.innerHTML = '<b>' + filteredSkills.length + '</b> 个 Skill · ' +
      userCount + ' 自定义 · ' + officialCount + ' 官方' +
      (pinnedCount ? ' · ' + pinnedCount + ' 置顶' : '');
    container.innerHTML = filteredSkills.map(skill => skillCard(skill)).join('');
  }

  function skillCard(s) {
    const badges = [];
    if (s.pinned) badges.push('<span class="skill-badge pinned">📌 置顶</span>');
    badges.push(s.isOfficial
      ? '<span class="skill-badge official">官方</span>'
      : '<span class="skill-badge user">自定义</span>');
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
      noteHtml = '<div class="skill-note" data-act="editNoteInline" data-skill="' + esc(s.name) + '">💡 ' + esc(s.userNote) + '</div>';
    }

    const expanded = !!skillExpanded[s.name];
    const expandedClass = expanded ? ' expanded' : '';

    // 详细信息（仅展开时显示）
    const detailHtml = '<div class="skill-detail">' +
      '<div class="skill-path">📁 ' + esc(s.path) + '</div>' +
    '</div>';

    return '<div class="skill-card' + (s.pinned ? ' pinned' : '') + expandedClass + '" data-name="' + esc(s.name) + '" data-expanded="' + expanded + '">' +
      '<div class="skill-header">' +
        '<div class="skill-name">' + esc(s.name) + '</div>' +
        '<div class="skill-actions">' +
          '<button class="skill-btn" data-act="copyCmd" title="复制调用命令">📋</button>' +
          '<button class="skill-btn" data-act="togglePin" title="' + (s.pinned ? '取消置顶' : '置顶') + '">' +
            (s.pinned ? '⭐' : '☆') +
          '</button>' +
          (s.isOfficial ? '' : '<button class="skill-btn" data-act="edit" title="编辑">✏️</button>') +
          '<button class="skill-btn" data-act="addNote" title="添加/编辑备注">💬</button>' +
        '</div>' +
      '</div>' +
      '<div class="skill-desc">' + esc(s.description) + '</div>' +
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

export function activate(context: vscode.ExtensionContext): void {
  // 载入持久化的归档集合与每会话上限覆盖。
  storage = context.globalState;
  archivedSessions = new Set(storage.get<string[]>('archivedSessions', []));
  limitOverrides = storage.get<Record<string, number>>('limitOverrides', {});
  skillNotes = storage.get<Record<string, string>>('skillNotes', {});
  pinnedSkills = new Set(storage.get<string[]>('pinnedSkills', []));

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
