import { agents } from '../types.ts';
import type { Agent, Quota, Sample, Session, Tokens, Turn } from '../types.ts';
import { tokenFields } from '../utils/text.ts';

export const windows = { '5h': 5, '24h': 24, '7d': 168 };

export function totals(samples: Sample[]): Tokens {
  const result = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  for (const point of samples) for (const key of tokenFields) result[key] += point[key];
  return result;
}

export const cacheHit = ({ input, cacheRead, cacheWrite }: Tokens) => {
  const total = input + cacheWrite + cacheRead;
  return total ? cacheRead / total : null;
};

export const burn = (tokens: Tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
export const turnSamples = (turns: Turn[]) => turns.flatMap(turn => turn.samples);

export function rolling(samples: Sample[], now: number) {
  return Object.fromEntries(Object.entries(windows).map(([label, hours]) =>
    [label, totals(samples.filter(point => point.at >= now - hours * 3_600_000 && point.at <= now))]));
}

export function efficiency(session: Session, delegated = false) {
  const tokens = totals(turnSamples(session.turns));
  const hit = cacheHit(tokens);
  const hints: string[] = [];
  if (session.turns.filter(turn => turn.prompt).length > 1 && hit !== null && hit < 0.4) {
    hints.push('Cache hit below 40%. Keep repeated context stable across turns.');
  }
  if (delegated && session.turns.some(turn => turn.prompt.length > 12_000)) {
    hints.push('Worker prompt exceeds 12,000 characters. Refer to a brief file for large handoffs.');
  }
  if (session.turns.some(turn => turn.tools.filter(tool => tool.input || tool.name !== 'System log').length > 25)) {
    hints.push('More than 25 tool calls or retries in a turn. Review the failing commands before retrying.');
  }
  return { tokens, cacheHit: hit, hints };
}

export function headroom(status: { agent: Agent; installed: boolean; enabled: boolean; active: boolean; model?: string; quotas: Quota[] }[], now: number) {
  return status.filter(friend => friend.installed && friend.enabled).map(friend => {
    const family = friend.model && (/gemini/i.test(friend.model) ? 'gemini' : /claude|gpt/i.test(friend.model) ? 'claude-gpt' : undefined);
    const quota = friend.quotas.filter(quota => (!quota.resetsAt || quota.resetsAt > now)
      && (friend.agent !== 'antigravity' || !quota.modelFamily || quota.modelFamily === family))
      .sort((a, b) => a.remaining - b.remaining)[0];
    return { agent: friend.agent, idle: !friend.active, remaining: quota?.remaining ?? null, window: quota?.label };
  }).sort((a, b) => Number(b.idle) - Number(a.idle) || (b.remaining ?? -1) - (a.remaining ?? -1)
    || agents.indexOf(a.agent) - agents.indexOf(b.agent));
}
