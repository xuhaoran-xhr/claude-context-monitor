export type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItem {
  content: string;
  status: TodoStatus;
  activeForm?: string;
}

export interface TodoProgress {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  todos: TodoItem[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function normalizeStatus(v: unknown): TodoStatus | undefined {
  return v === 'pending' || v === 'in_progress' || v === 'completed' ? v : undefined;
}

function normalizeTodo(v: unknown): TodoItem | undefined {
  if (!isRecord(v) || typeof v.content !== 'string') {
    return undefined;
  }
  const status = normalizeStatus(v.status);
  if (!status) {
    return undefined;
  }
  const content = v.content.trim();
  if (!content) {
    return undefined;
  }
  const item: TodoItem = { content, status };
  if (typeof v.activeForm === 'string' && v.activeForm.trim()) {
    item.activeForm = v.activeForm.trim();
  }
  return item;
}

function summarize(todos: TodoItem[]): TodoProgress | undefined {
  if (todos.length === 0) {
    return undefined;
  }
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const t of todos) {
    if (t.status === 'completed') {
      completed++;
    } else if (t.status === 'in_progress') {
      inProgress++;
    } else {
      pending++;
    }
  }
  return {
    total: todos.length,
    completed,
    inProgress,
    pending,
    todos,
  };
}

export function extractTodoProgressFromContent(content: unknown): TodoProgress | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  let latest: TodoProgress | undefined;
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_use' || block.name !== 'TodoWrite') {
      continue;
    }
    const input = block.input;
    if (!isRecord(input) || !Array.isArray(input.todos)) {
      continue;
    }
    const todos = input.todos
      .map((t) => normalizeTodo(t))
      .filter((t): t is TodoItem => Boolean(t));
    const progress = summarize(todos);
    if (progress) {
      latest = progress;
    }
  }
  return latest;
}

export function extractLatestTodoProgress(lines: string[]): TodoProgress | undefined {
  let latest: TodoProgress | undefined;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.message)) {
      continue;
    }
    const progress = extractTodoProgressFromContent(parsed.message.content);
    if (progress) {
      latest = progress;
    }
  }
  return latest;
}
