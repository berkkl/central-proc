import { join } from 'node:path';
import { claudeModel } from './adapters/claude.ts';
import type { Roots } from './config.ts';
import { quickCommand } from './engine/dispatcher.ts';
import type { Agent, Friend, Model, Session } from './types.ts';
import { entries, readJson, readJsonl, SessionCache } from './utils/jsonl.ts';
import { isModelId, modelPrice } from '../web/shared.js';

function model(id: unknown, label?: unknown, description?: unknown): Model[] {
  if (!isModelId(id)) return [];
  const title = typeof label === 'string' && label.trim() ? label.trim() : id;
  return [{ id, label: title, ...modelPrice(id, title),
    ...(typeof description === 'string' && description.trim() ? { description: description.trim() } : {}) }];
}

function unique(models: Model[]) {
  const seen = new Set<string>();
  return models.filter(({ id }) => {
    const key = id.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function parseCodexModels(source: unknown): Model[] {
  const entries = (source as { models?: unknown })?.models;
  if (!Array.isArray(entries)) return [];
  const priority = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : Infinity;
  return unique(entries.filter(row => row?.visibility === 'list')
    .sort((a, b) => priority(a.priority) - priority(b.priority))
    .flatMap(row => model(row.slug, row.display_name, row.description)));
}

export function parseAgyModels(output: string): Model[] {
  return unique(output.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').split(/\r?\n/).flatMap(line => {
    const [id, label] = line.split('\t').map(value => value.trim());
    return !label || /^(?:id|model(?:[ _-]?id)?)$/i.test(id) ? [] : model(id, label);
  }));
}

export function parseGrokModels(source: unknown): Model[] {
  const models = (source as { models?: Record<string, { info?: Record<string, unknown> }> })?.models;
  if (!models || typeof models !== 'object' || Array.isArray(models)) return [];
  return unique(Object.values(models).flatMap(row => {
    const info = row?.info;
    return info && !info.hidden ? model(info.id, info.name, info.description) : [];
  }));
}

export function parseClaudeModels(ids: Iterable<string>): Model[] {
  const aliases = ['Fable', 'Opus', 'Sonnet', 'Haiku'].flatMap(label => model(label.toLowerCase(), label + ' (alias)'));
  return unique([...aliases, ...[...ids].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en')).flatMap(id => {
    const match = id.match(/^claude-(fable|opus|sonnet|haiku)(?:-(\d)(?:-(\d{1,2}))?)?(?:-(\d{8}))?$/i);
    const label = match && ('Claude ' + match[1][0].toUpperCase() + match[1].slice(1).toLowerCase()
      + (match[2] ? ' ' + match[2] + (match[3] ? '.' + match[3] : '') : '') + (match[4] ? ' · ' + match[4] : ''));
    return model(id, label);
  })]);
}

const nestedClaude = new SessionCache<string[]>();
function nestedClaudeModels(dir: string, root: string, nested = false): string[] {
  return entries(dir).flatMap(entry => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return nestedClaudeModels(file, root, true);
    if (!nested || !entry.isFile() || !file.endsWith('.jsonl')) return [];
    return nestedClaude.get([file], () => [...new Set((readJsonl(file, root) ?? []).map(claudeModel).filter(isModelId))]) ?? [];
  });
}

const fileModels = new SessionCache<Model[]>();
export class ModelCatalog {
  private agy: Model[] = [];
  private checkedAt = -Infinity;
  private pending?: Promise<void>;
  private agySessions: Session[] = [];
  private agyObserved: Model[] = [];
  private claudeSessions: Session[] = [];
  private claude: Model[] = parseClaudeModels([]);
  private claudeCheckedAt = -Infinity;

  refreshAgy(binary: string | undefined, cwd: string) {
    if (this.pending) return this.pending;
    if (!binary || Date.now() - this.checkedAt < 600_000) return Promise.resolve();
    this.checkedAt = Date.now();
    this.pending = quickCommand(binary, ['models'], cwd, 8000).then(output => {
      this.agy = parseAgyModels(output);
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  pool(agent: Agent, dirs: Roots, sessions: Session[], friend: Friend): Model[] {
    const { cli, defaultModel } = friend;
    let models: Model[];
    if (agent === 'antigravity') {
      if (!this.agy.length && (sessions.length !== this.agySessions.length
        || sessions.some((session, i) => session !== this.agySessions[i]))) {
        this.agySessions = sessions;
        this.agyObserved = unique(sessions.flatMap(session =>
          [session.model, ...session.turns.map(turn => turn.model)].flatMap(id => model(id))));
      }
      models = this.agy.length ? this.agy : this.agyObserved;
    } else if (agent === 'claude') {
      if (Date.now() - this.claudeCheckedAt >= 60_000 || sessions.length !== this.claudeSessions.length
        || sessions.some((session, i) => session.observedModels !== this.claudeSessions[i].observedModels)) {
        const nested = entries(join(dirs.claude, 'projects')).filter(entry => entry.isDirectory())
          .flatMap(entry => nestedClaudeModels(join(dirs.claude, 'projects', entry.name), dirs.claude));
        this.claude = parseClaudeModels(new Set([...nested, ...sessions.flatMap(session => session.observedModels ?? [])]));
        this.claudeSessions = sessions;
        this.claudeCheckedAt = Date.now();
      }
      models = this.claude;
    } else if (agent === 'codex' || agent === 'grok') {
      const file = join(dirs[agent], 'models_cache.json');
      const parse = agent === 'codex' ? parseCodexModels : parseGrokModels;
      models = fileModels.get([file], () => parse(readJson(file, dirs[agent]))) ?? [];
    } else {
      models = unique([...(cli?.models ?? []), defaultModel, ...sessions.map(session => session.model)].flatMap(id => model(id)));
    }
    return models.map(item => item.id === defaultModel ? { ...item, isDefault: true } : item);
  }
}
