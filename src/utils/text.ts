import type { Sample, Session, Tokens, Turn } from '../types.ts';
import type { Row } from './jsonl.ts';

export const string = (value: unknown) => typeof value === 'string' ? value : '';
export const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
export const time = (value: unknown, fallback = 0) => {
  const result = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : Date.parse(string(value));
  return Number.isFinite(result) && result > 0 ? result : fallback;
};
export function content(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(block => {
    const { type, text, content: inner } = block ?? {};
    return !type || ['text', 'input_text', 'output_text', 'summary_text', 'tool_result'].includes(type)
      ? (typeof block === 'string' ? block : content(text ?? inner)) : '';
  }).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const block = value as Row;
    return content(block.text ?? block.content ?? block.parts);
  }
  return '';
}
export const describe = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
export function commandText(value: unknown) {
  const raw = string(value).trim();
  return raw.startsWith('"') && raw.endsWith('"') && raw.includes('\\"')
    ? raw.slice(1, -1).replace(/\\"/g, '"') : raw;
}
export const unwrap = (value: string) => (value.match(/<USER_REQUEST[^>]*>([\s\S]*?)<\/USER_REQUEST>/i)?.[1]
  ?? value.replace(/<ADDITIONAL_METADATA[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')).trim();
// Windows PowerShell can read UTF-8 handoff files as Windows-1252 before piping them.
const legacyDecoder = new TextDecoder('windows-1252');
const legacyPunctuation = new RegExp([...' –—‘’“”•…←→↔'].map(char => legacyDecoder.decode(Buffer.from(char))).join('|'), 'g');
export const fingerprint = (value: string) => unwrap(value).replace(legacyPunctuation, ' ').normalize('NFKC')
  .replace(/[\p{P}\p{S}\s]+/gu, ' ').toLowerCase().slice(0, 240).trim();
export const displayText = (text: string, limit = 200) => text.replace(/\s+/g, ' ').trim().slice(0, limit);
export const titleOf = (session: Session) => displayText(
  (session.title || session.turns.find(turn => turn.prompt)?.prompt || '')
    .replace(/<\/?(?:command-message|image)\b[^>]*>/gi, ' ')
) || session.id;

export function sample(usage: Row, at: number, cachedIncluded = false): Sample {
  const cacheRead = number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_input_tokens ?? usage.cacheRead);
  const input = number(usage.input_tokens ?? usage.prompt_tokens ?? usage.input);
  return {
    at, input: Math.max(0, input - (cachedIncluded ? cacheRead : 0)), cacheRead,
    cacheWrite: number(usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cache_write_tokens ?? usage.cacheWrite),
    output: number(usage.output_tokens ?? usage.completion_tokens ?? usage.output),
    reasoning: number(usage.reasoning_output_tokens ?? usage.thinking_tokens ?? usage.output_tokens_details?.thinking_tokens ?? usage.reasoning_tokens ?? usage.reasoning),
  };
}

export const tokenFields = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'] as const satisfies readonly (keyof Tokens)[];

export function addTurn(session: Session, at: number, prompt = '', id = String(session.turns.length + 1)): Turn {
  const turn: Turn = { id, at, prompt, response: '', thinking: '', tools: [], samples: [], model: session.model };
  session.turns.push(turn);
  return turn;
}
