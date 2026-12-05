import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { BuiltinAgent } from './types.ts';

export type Roots = Record<BuiltinAgent | 'central', string>;
export const commands: Record<BuiltinAgent, string> = { antigravity: 'agy', codex: 'codex', claude: 'claude', grok: 'grok' };

export function roots(home = homedir(), env = process.env): Roots {
  return {
    antigravity: resolve(env.CENTRAL_PROC_ANTIGRAVITY_DIR || join(home, '.gemini', 'antigravity-cli')),
    codex: resolve(env.CENTRAL_PROC_CODEX_DIR || join(home, '.codex')),
    claude: resolve(env.CENTRAL_PROC_CLAUDE_DIR || join(home, '.claude')),
    grok: resolve(env.CENTRAL_PROC_GROK_DIR || join(home, '.grok')),
    central: resolve(env.CENTRAL_PROC_DIR || env.CENTRAL_PROC_HOME_DIR || join(home, '.central-proc')),
  };
}

export function findBinary(command: string, env = process.env, home = homedir()): string | undefined {
  const windows = process.platform === 'win32';
  if (!isAbsolute(command) && !/^[\w.-]+$/.test(command)) return;
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const paths = isAbsolute(command) ? [command] : [
    ...(env.PATH ?? env.Path ?? '').split(delimiter).map(part => part.replace(/^"|"$/g, '')).filter(isAbsolute),
    join(home, '.local', 'bin'), join(home, 'bin'), join(home, '.grok', 'bin'), join(home, '.cargo', 'bin'),
    ...(windows ? (env.APPDATA ? [join(env.APPDATA, 'npm')] : []) : [
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', join(home, '.npm-global', 'bin'),
    ]),
  ].map(dir => join(dir, command));
  if (windows && /^agy(?:\.exe)?$/i.test(command)) paths.push(join(localAppData, 'agy', 'bin', 'agy.exe'));
  for (const base of paths) {
    const candidates = !windows || /\.(exe|com|cmd|bat)$/i.test(base)
      ? [base] : ['.exe', '.cmd', '.com', '.bat'].map(ext => base + ext);
    for (const file of candidates) {
      try {
        if (!statSync(file).isFile()) continue;
        accessSync(file, windows ? constants.F_OK : constants.X_OK);
        return file;
      } catch { /* Continue along PATH. */ }
    }
  }
}
