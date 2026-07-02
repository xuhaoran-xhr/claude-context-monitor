export interface PlanProgress {
  title: string;
  body: string;
  chars: number;
  planFilePath?: string;
  source?: PlanSource;
}

export interface PlanSource {
  file?: string;
  line: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function titleFromPlan(plan: string): string {
  const firstNonEmpty = plan
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstNonEmpty) {
    return '未命名计划';
  }
  return firstNonEmpty.replace(/^#{1,6}\s*/, '').trim() || '未命名计划';
}

function normalizePlan(v: unknown, planFilePath?: unknown): PlanProgress | undefined {
  if (typeof v !== 'string') {
    return undefined;
  }
  const body = v.trim();
  if (!body) {
    return undefined;
  }
  const result: PlanProgress = {
    title: titleFromPlan(body),
    body,
    chars: body.length,
  };
  if (typeof planFilePath === 'string' && planFilePath.trim()) {
    result.planFilePath = planFilePath.trim();
  }
  return result;
}

export function extractPlanFromContent(content: unknown): PlanProgress | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  let latest: PlanProgress | undefined;
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_use' || block.name !== 'ExitPlanMode') {
      continue;
    }
    const input = block.input;
    if (!isRecord(input)) {
      continue;
    }
    const plan = normalizePlan(input.plan, input.planFilePath);
    if (plan) {
      latest = plan;
    }
  }
  return latest;
}

export function extractLatestPlan(lines: string[]): PlanProgress | undefined {
  let latest: PlanProgress | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.message)) {
      continue;
    }
    const plan = extractPlanFromContent(parsed.message.content);
    if (plan) {
      latest = { ...plan, source: { line: i + 1 } };
    }
  }
  return latest;
}
