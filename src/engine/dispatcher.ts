import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { adapterFor, customInvocation } from '../adapters/registry.ts';
import { findBinary } from '../config.ts';
import { friends } from '../friends.ts';
import { isAgentId, sessionKey } from '../types.ts';
import type { Friend, Run, RunOptions, Session, TeamMember } from '../types.ts';
import { credentialPath, parseJson, readJsonl, readTail } from '../utils/jsonl.ts';
import { isPidAlive } from '../utils/process.ts';
import { content, requestText, sample, string, tokenFields } from '../utils/text.ts';
import { isModelId, teamContract, teamSafeNote } from '../../web/shared.js';

export function spawnCLI(binary: string, args: string[], cwd: string, group = false, teamRunId?: string): ChildProcess {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (name === 'CPROC_TOKEN' || name === 'CPROC_PARENT_RUN'
      || (process.platform === 'win32' && name === 'NODEFAULTCURRENTDIRECTORYINEXEPATH')) delete env[key];
  }
  if (process.platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
  if (teamRunId) env.CPROC_PARENT_RUN = teamRunId;
  const options = { cwd, env, windowsHide: true, detached: group && process.platform !== 'win32' };
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(binary)) return spawn(binary, args, options);
  // Batch shims forward arguments through another cmd parsing pass. Keep prompts in stdin or a file.
  const quote = (value: string) => {
    if (/["%!^&|<>\r\n\0]/.test(value)) throw new Error('This Windows shim needs plain arguments. Use the native executable for shell metacharacters.');
    return '"' + value.replace(/\\+$/, tail => tail + tail) + '"';
  };
  const command = '"' + [quote(binary), ...args.map(quote)].join(' ') + '"';
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', command],
    { ...options, windowsVerbatimArguments: true });
}

export function quickCommand(binary: string, args: string[], cwd: string, timeoutMs = 5000): Promise<string> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try { child = spawnCLI(binary, args, cwd, true); } catch { resolve(''); return; }
    let output = '';
    const timeout = setTimeout(() => { terminate(child); resolve(''); }, timeoutMs);
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.stderr?.resume();
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (output.length < 256 * 1024) output += chunk;
    });
    child.once('error', () => { clearTimeout(timeout); resolve(''); });
    child.once('close', code => { clearTimeout(timeout); resolve(code === 0 ? output : ''); });
  });
}

function terminate(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const command = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(command, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    const stopLauncher = () => {
      child.kill();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    killer.on('error', stopLauncher);
    killer.on('exit', code => { if (code !== 0) stopLauncher(); });
  } else {
    const pid = child.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch { child.kill(); }
    const force = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* The process group exited. */ }
    }, 1500);
    force.unref();
  }
}

function invocation(options: RunOptions, id: string, extras: string[], promptFile: string) {
  const { agent, model, resume, permission = 'safe' } = options;
  const modelArgs = model ? ['--model', model] : [];
  const preset = permission === 'safe' ? 'plan' : permission === 'auto' ? 'auto' : 'bypassPermissions';
  if (agent === 'codex') {
    const mode = permission === 'yolo' ? ['--dangerously-bypass-approvals-and-sandbox']
      : ['--sandbox', permission === 'safe' ? 'read-only' : 'workspace-write', '-c', 'approval_policy=never'];
    return ['exec', '--json', '--skip-git-repo-check', ...mode, ...modelArgs, ...extras, ...(resume ? ['resume', resume] : []), '-'];
  }
  // agy 1.5.26+ rejects a bare -p before another flag and reads no prompt from stdin, so attach it.
  if (agent === 'antigravity') return ['-p=' + options.prompt, '--output-format', 'stream-json', ...modelArgs,
    ...(permission === 'yolo' ? ['--dangerously-skip-permissions'] : ['--mode', preset, '--sandbox']),
    ...(resume ? ['--conversation', resume] : []), ...extras];
  const session = resume ? ['--resume', resume] : ['--session-id', id];
  if (agent === 'claude') return ['-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', preset, ...session, ...modelArgs, ...extras];
  return ['--prompt-file', promptFile, '--output-format', 'streaming-json', '--permission-mode', preset,
    ...session, ...modelArgs, ...extras];
}

const utilityPrefix = 'cproc-utility-';
export function isUtilityWorkspace(cwd: string) {
  return basename(cwd).startsWith(utilityPrefix) && dirname(cwd) === realpathSync(tmpdir());
}

export async function runUtility(member: TeamMember, friend: Friend, prompt: string, signal: AbortSignal) {
  if (!friend.enabled || (friend.cli && (!friend.cli.safeArgs?.length || (member.model && !friend.cli.modelFlag)))) {
    throw new Error('The utility friend needs Safe Args and a Model Flag to run with the selected model.');
  }
  const adapter = adapterFor(member.agent, friend);
  const binary = findBinary(adapter.command);
  if (!binary) throw new Error('The utility CLI is unavailable.');
  signal.throwIfAborted();
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), utilityPrefix));
  const promptFile = join(cwd, 'prompt.txt');
  try {
    const options = { ...member, cwd, prompt, permission: 'safe' as const };
    const fromFile = member.agent === 'grok';
    if (fromFile) writeFileSync(promptFile, prompt, { mode: 0o600, flag: 'wx' });
    const launch = friend.cli ? customInvocation(friend.cli, options, [])
      : { args: invocation(options, randomUUID(), [], promptFile), stdin: fromFile || member.agent === 'antigravity' ? undefined : prompt };
    const output = await new Promise<string>((done, reject) => {
      const child = spawnCLI(binary, launch.args, cwd, true);
      let stdout = '', failure: Error | undefined;
      const stop = (error: Error) => {
        failure ??= error;
        terminate(child);
      };
      const cancel = () => stop(new Error('Utility model run cancelled.'));
      signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(() => stop(new Error('The utility model timed out.')), 90_000);
      child.stdin?.on('error', () => {});
      child.stdin?.end(launch.stdin);
      child.stderr?.resume();
      child.stdout?.setEncoding('utf8').on('data', chunk => {
        if (stdout.length + chunk.length > 256 * 1024) stop(new Error('The utility model returned too much output.'));
        else stdout += chunk;
      });
      child.once('error', () => { failure ??= new Error('The utility CLI could not start.'); });
      child.once('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (failure || code !== 0) reject(failure ?? new Error('The utility CLI exited with code ' + code + '.'));
        else done(stdout);
      });
    });
    let final = '', streamed = '', json = false;
    for (const line of output.split('\n')) {
      const row = parseJson(line);
      if (!row) continue;
      json = true;
      if (row.is_error || row.type === 'error') throw new Error('The utility model reported an error.');
      if (row.type === 'item.completed' && row.item?.type === 'agent_message') final = string(row.item.text);
      if (row.type === 'result') final = content(row.result ?? row.response ?? row.text ?? row.output) || final;
      if (row.type === 'assistant') final = content(row.message?.content ?? row.content) || final;
      if (row.type === 'message' && row.role === 'assistant') {
        if (row.delta) streamed += content(row.content);
        else final = content(row.content) || final;
      }
      const update = row.update ?? row.params?.update ?? row;
      if (update.sessionUpdate === 'agent_message_chunk') streamed += content(update.content);
    }
    const result = (final || streamed || (json ? '' : output)).trim();
    if (!result) throw new Error('The utility model returned no text.');
    return result;
  } finally {
    if (isUtilityWorkspace(cwd)) rmSync(cwd, { recursive: true, force: true });
  }
}

type Active = { child: ChildProcess; stopping: boolean; finished?: Promise<Run> };
const runId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const resumeId = (value: string) => value.length <= 1024 && !/^[\s-]|[\x00-\x1f\x7f]/.test(value);

function contextPrompt(session: Session, prompt: string) {
  const excerpt = (text: string | undefined, limit: number) => {
    const line = text?.replace(/\s+/g, ' ').trim() || 'Unavailable';
    return line.length > limit ? line.slice(0, limit - 1).trimEnd() + '…' : line;
  };
  return 'Previous session context. Opening goal: ' + excerpt(requestText(session.turns.find(turn => turn.prompt)?.prompt ?? ''), 550)
    + '. Latest response: ' + excerpt(session.turns.findLast(turn => turn.response)?.response, 820)
    + '. New request: ' + prompt;
}

export class Dispatcher {
  readonly dir: string;
  private active = new Map<string, Active>();
  private session?: (agent: string, id: string) => Session | undefined;

  constructor(dir: string, session?: (agent: string, id: string) => Session | undefined) {
    this.dir = dir;
    this.session = session;
  }

  logs(id: string) {
    if (!runId.test(id)) return;
    return readTail(join(this.dir, 'run-logs', id + '.log'), 64 * 1024, this.dir, true);
  }

  start(options: RunOptions, output?: (chunk: string, stderr: boolean) => void) {
    const team = options.team;
    const orchestrates = team && options.target === 'orchestrate';
    const inherited = process.env.CPROC_PARENT_RUN;
    const qa = options.target === 'reviewer' || (options.role === 'reviewer' && !options.parent && !!inherited && runId.test(inherited));
    const permission = qa ? 'safe' : options.permission ?? 'safe';
    if (orchestrates && permission === 'safe') throw new Error(teamSafeNote);
    const cwd = realpathSync(options.cwd);
    if (!statSync(cwd).isDirectory() || credentialPath(cwd)) throw new Error('Workspace must be an accessible directory.');
    if (!isAgentId(options.agent)) throw new Error('Invalid friend ID.');
    const friend = friends(this.dir, cwd)[options.agent];
    if (!friend) throw new Error('Unknown friend. Add it in Friends & Setup or global friends.json.');
    if (!friend.enabled) throw new Error('This friend is disabled.');
    if (permission === 'safe' && friend.cli && !friend.cli.safeArgs?.length) {
      throw new Error('This custom friend has no Safe Args. Configure read-only arguments in Friends & Setup to use Safe or Direct QA.');
    }
    options = { ...options, permission };
    const adapter = adapterFor(options.agent, friend);
    const binary = findBinary(adapter.command);
    if (!binary) throw new Error(adapter.command + ' was not found on PATH or in standard install directories.');
    const model = options.model || friend.defaultModel;
    if ((options.resume && !resumeId(options.resume)) || model?.trimStart().startsWith('-') || (options.team && model && !isModelId(model))) {
      throw new Error('Invalid model or session ID.');
    }
    const originalPrompt = options.prompt;
    const selected = options.resume ? this.session?.(options.agent, options.resume) : undefined;
    if (selected && (!selected.cwd || realpathSync(selected.cwd) !== cwd)) throw new Error('Continued sessions must match the workspace and friend.');
    const continuation = options.resume
      ? adapter.supportsResume && (!friend.cli || selected?.nativeSessionId) ? 'native' : 'context'
      : undefined;
    let continuedFrom: string | undefined;
    if (continuation === 'context') {
      if (!selected) throw new Error('Choose a recorded session to continue with context.');
      continuedFrom = sessionKey(selected);
      options = { ...options, resume: undefined, parent: undefined, prompt: contextPrompt(selected, options.prompt) };
    }
    const publicResume = options.resume;
    if (selected?.nativeSessionId && options.resume) {
      if (!resumeId(selected.nativeSessionId)) throw new Error('Invalid native session ID.');
      options = { ...options, resume: selected.nativeSessionId };
    }
    const parentRunId = !continuedFrom && !options.parent && inherited && runId.test(inherited) ? inherited : undefined;
    if (qa) options = { ...options,
      prompt: 'Read-only QA audit. Inspect the work and report findings with evidence. Do not modify files.\n\n' + options.prompt };
    if (orchestrates) options = { ...options, prompt: teamContract(team, permission) + '\n\n' + options.prompt };
    if (options.attachHandoff) options = { ...options,
      prompt: 'Read ' + (options.handoffPath ?? '.central-proc/handoff.md') + ' first for current project state and next steps.\n\n' + options.prompt };
    options = { ...options, model, role: options.role || friend.role };
    const id = randomUUID();
    const recorded = !!friend.cli || continuation === 'context';
    const record: Run = {
      id, agent: options.agent, cwd, model: options.model, role: options.role, startedAt: Date.now(), updatedAt: Date.now(),
      phase: 'running', parentSessionId: options.parent,
      parentRunId, continuedFrom,
      target: options.target, team, continuation, recorded: recorded || undefined,
      childSessionId: publicResume || (recorded || ['claude', 'grok'].includes(options.agent) ? id : undefined),
      nativeSessionId: friend.cli ? options.resume : undefined,
    };
    const logDir = join(this.dir, 'run-logs');
    const taskFile = join(logDir, id + '.log');
    const responseFile = join(logDir, id + '.response');
    const promptFile = join(this.dir, 'prompt-' + id + '.txt');
    const runsFile = join(this.dir, 'runs.jsonl');
    const out = options.out ? resolve(cwd, options.out) : undefined;
    if (out && (credentialPath(out) || credentialPath(join(realpathSync(dirname(out)), basename(out))))) {
      throw new Error('Output must use a non-credential file.');
    }
    if (out) {
      try {
        if (credentialPath(realpathSync(out)) || statSync(out).nlink !== 1) throw new Error('Output must use a regular local file.');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const persist = () => appendFileSync(runsFile, JSON.stringify(record) + '\n', { mode: 0o600 });
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const fromFile = options.agent === 'grok';
    const launch = friend.cli ? customInvocation(friend.cli, options, friend.extraArgs)
      : { args: invocation(options, id, friend.extraArgs, promptFile),
        stdin: fromFile || options.agent === 'antigravity' ? undefined : options.prompt };
    const cleanup = () => {
      if (fromFile) try { unlinkSync(promptFile); } catch { /* The prompt file is temporary. */ }
    };
    let child: ChildProcess;
    try {
      writeFileSync(taskFile, '', { mode: 0o600, flag: 'wx' });
      if (recorded) {
        writeFileSync(join(logDir, id + '.prompt'), originalPrompt, { mode: 0o600, flag: 'wx' });
        writeFileSync(responseFile, '', { mode: 0o600, flag: 'wx' });
      }
      if (fromFile) writeFileSync(promptFile, options.prompt, { mode: 0o600, flag: 'wx' });
      child = spawnCLI(binary, launch.args, cwd, true, orchestrates ? id : undefined);
      record.pid = child.pid;
      persist();
    } catch (error) {
      cleanup();
      if (child!) {
        child.on('error', () => {});
        terminate(child);
      }
      throw error;
    }
    const active: Active = { child, stopping: false };
    this.active.set(id, active);
    let pending = '', final = '', streamed = '', raw = '', failure = false, logged = 0, responseBytes = 0;
    const capture = (line: string) => {
      const row = parseJson(line);
      if (!row) return;
      const sessionId = string(row.thread_id ?? row.session_id ?? row.conversation_id ?? row.sessionId ?? row.conversationId
        ?? (friend.cli && row.type === 'session' ? row.id : undefined));
      const sessionField = friend.cli ? 'nativeSessionId' : 'childSessionId';
      if (sessionId && resumeId(sessionId) && ['thread.started', 'session.started', 'session_start', 'session', 'init', 'system', 'result'].includes(row.type)
        && record[sessionField] !== sessionId) {
        record[sessionField] = sessionId;
        record.updatedAt = Date.now();
        persist();
      }
      if (row.type === 'item.completed' && row.item?.type === 'agent_message') final = string(row.item.text) || final;
      if (row.type === 'result') final = content(row.result ?? row.response ?? row.text ?? row.output) || final;
      if (friend.cli && (row.type === 'result' || row.type === 'turn.completed') && row.usage && typeof row.usage === 'object') {
        const usage = sample(row.usage, Date.now(), row.type === 'turn.completed' || 'cached_input_tokens' in row.usage);
        if (tokenFields.some(field => usage[field])) record.usage = usage;
      }
      const update = row.update ?? row.params?.update ?? row;
      if (update.sessionUpdate === 'agent_message_chunk') streamed += content(update.content);
      if (row.type === 'message' && row.role === 'assistant') {
        const text = content(row.content);
        if (row.delta) streamed += text;
        else if (text) final = text;
      }
    };
    const write = (chunk: string, stderr: boolean) => {
      try {
        if (logged < 8 * 1024 * 1024) {
          appendFileSync(taskFile, chunk, { mode: 0o600 });
          logged += Buffer.byteLength(chunk);
        }
        output?.(chunk, stderr);
        if (stderr) return;
        if (recorded && responseBytes < 8 * 1024 * 1024) {
          appendFileSync(responseFile, chunk);
          responseBytes += Buffer.byteLength(chunk);
        }
        raw = (raw + chunk).slice(-1024 * 1024);
        pending += chunk;
        const lines = pending.split('\n');
        pending = (lines.pop() ?? '').slice(-1024 * 1024);
        for (const line of lines) capture(line);
        streamed = streamed.slice(-8 * 1024 * 1024);
      } catch (error) {
        failure = true;
        output?.(String(error) + '\n', true);
        terminate(child);
      }
    };
    child.stdout?.setEncoding('utf8').on('data', chunk => write(chunk, false));
    child.stderr?.setEncoding('utf8').on('data', chunk => write(chunk, true));
    child.stdin?.on('error', () => {});
    child.stdin?.end(launch.stdin);
    child.on('error', error => { failure = true; write(error.message + '\n', true); });
    const finished = new Promise<Run>((done, reject) => child.once('close', code => {
      this.active.delete(id);
      cleanup();
      record.phase = active.stopping ? 'stopped' : code === 0 && !failure ? 'done' : 'failed';
      record.exitCode = code ?? undefined;
      record.updatedAt = Date.now();
      try {
        if (pending) capture(pending);
        if (recorded && (final || streamed)) writeFileSync(responseFile, (final || streamed).slice(-1024 * 1024));
        if (out && !active.stopping) writeFileSync(out, final || streamed || raw, { mode: 0o600 });
        persist();
        done({ ...record });
      } catch (error) {
        record.phase = 'failed';
        try { persist(); } catch { /* State could not be written. */ }
        reject(error);
      }
    }));
    active.finished = finished;
    return { run: { ...record }, finished };
  }

  stop(id: string) {
    const active = this.active.get(id);
    if (!active) return false;
    if (active.stopping) return true;
    active.stopping = true;
    terminate(active.child);
    return true;
  }

  owns(id: string) { return this.active.has(id); }

  stopAll() {
    const pending = [...this.active.values()].map(active => active.finished);
    for (const id of this.active.keys()) this.stop(id);
    return Promise.allSettled(pending);
  }
}

export function readRuns(dir: string) {
  const rows = readJsonl(join(dir, 'runs.jsonl'), dir) ?? [];
  const runs = new Map<string, Run>();
  for (const row of rows) if (typeof row.id === 'string' && runId.test(row.id) && isAgentId(row.agent) && row.phase) {
    const run = row as Run;
    if (run.continuation === 'context') {
      run.continuedFrom ??= run.parentSessionId;
      delete run.parentSessionId;
      delete run.parentRunId;
    }
    runs.set(row.id, run);
  }
  return [...runs.values()].reverse().map(run => run.phase === 'running' && !isPidAlive(run.pid)
    ? { ...run, phase: 'stopped' as const } : run);
}

