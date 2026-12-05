import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agents } from './types.ts';
import type { Agent, Friend } from './types.ts';
import { readJson } from './utils/jsonl.ts';

export const defaults: Record<Agent, Friend> = {
  antigravity: { displayName: 'Antigravity', role: 'orchestrator', color: '#1f8a70', enabled: true, extraArgs: [], isOrchestrator: true },
  codex: { displayName: 'Codex', role: 'coder', color: '#d96b38', enabled: true, extraArgs: [], isOrchestrator: false },
  claude: { displayName: 'Claude Code', role: 'reviewer', color: '#e9b44c', enabled: true, extraArgs: [], isOrchestrator: false },
  grok: { displayName: 'Grok', role: 'scout', color: '#a688fa', enabled: true, extraArgs: [], isOrchestrator: false },
};

const projectFields = ['displayName', 'role', 'color', 'enabled', 'isOrchestrator', 'defaultModel'] as const;

export function friends(dir: string, cwd: string): Record<Agent, Friend> {
  const file = join(dir, 'friends.json');
  const global = readJson(file);
  if (!global) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch { /* The viewer also works with a read-only home. */ }
  }
  const project = readJson(join(cwd, '.central-proc.json'));
  const overrides = project?.friends ?? project;
  const enabledOrchestrator = agents.find(agent => overrides?.[agent]?.isOrchestrator === true)
    ?? agents.find(agent => overrides?.[agent]?.isOrchestrator !== false && global?.[agent]?.isOrchestrator === true);
  return Object.fromEntries(agents.map(agent => {
    const config = { ...defaults[agent], ...global?.[agent] };
    const override = overrides?.[agent];
    for (const field of projectFields) {
      if (override && Object.hasOwn(override, field)) config[field] = override[field];
    }
    for (const field of ['displayName', 'role', 'color'] as const) {
      if (typeof config[field] !== 'string') config[field] = defaults[agent][field];
    }
    if (!/^#[\da-f]{6}$/i.test(config.color)) config.color = defaults[agent].color;
    return [agent, {
      ...config,
      enabled: config.enabled !== false,
      isOrchestrator: enabledOrchestrator ? agent === enabledOrchestrator : config.isOrchestrator === true,
      defaultModel: typeof config.defaultModel === 'string' ? config.defaultModel : undefined,
      extraArgs: strings(config.extraArgs) ?? [],
      quotaCommand: strings(config.quotaCommand),
    }];
  })) as Record<Agent, Friend>;
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}
