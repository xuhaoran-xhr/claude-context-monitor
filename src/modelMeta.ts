export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | '';

export function modelFamilyFromModel(model: string): ModelFamily {
  const m = model.match(/claude-(opus|sonnet|haiku|fable)(?:-|$)/i);
  return m ? (m[1].toLowerCase() as ModelFamily) : '';
}

export function defaultContextLimitForModelFamily(modelFamily: string): number {
  return modelFamily === 'opus' || modelFamily === 'fable' ? 1000000 : 200000;
}

// model id -> friendly display name. claude-opus-4-8 -> Opus 4.8, claude-fable-5 -> Fable 5
export function prettyModel(model: string): string {
  const m = model.match(/claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i);
  if (m) {
    const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    return `${fam} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
  }
  return model;
}
