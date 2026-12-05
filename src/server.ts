import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskLog } from './adapters/antigravity.ts';
import { Dispatcher } from './engine/dispatcher.ts';
import { Store } from './engine/store.ts';
import { agents } from './types.ts';
import type { RunOptions, Team, TeamMember } from './types.ts';
import { parseJson, readText } from './utils/jsonl.ts';
import { isModelId, workerRoles } from '../web/shared.js';

const staticFiles: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'],
  '/shared.js': ['shared.js', 'text/javascript'], '/coffeehouse.js': ['coffeehouse.js', 'text/javascript'],
  '/graph.js': ['graph.js', 'text/javascript'],
};
const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const digest = (value: string) => createHash('sha256').update(value).digest();
const webRoot = fileURLToPath(new URL('../web/', import.meta.url));

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function runInput(req: IncomingMessage): Promise<RunOptions | undefined> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return;
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 256 * 1024) return;
  }
  const data = parseJson(body);
  if (!data || !agents.includes(data.agent) || typeof data.cwd !== 'string' || !isAbsolute(data.cwd)
    || typeof data.prompt !== 'string' || !data.prompt.trim()) return;
  if (['resume', 'model', 'role', 'parent'].some(key => data[key] != null && typeof data[key] !== 'string')) return;
  if (data.model && !isModelId(data.model)) throw new Error('Invalid model ID.');
  if (data.permission != null && !['safe', 'auto'].includes(data.permission)) return;
  const input: RunOptions = { agent: data.agent, cwd: data.cwd, prompt: data.prompt, model: data.model || undefined, role: data.role,
    parent: data.parent, resume: data.resume, permission: data.permission };
  if (data.team == null && data.target == null) return input;
  const target = data.target == null || data.target === 'orchestrate' ? 'orchestrate' : workerRoles.find(role => role === data.target);
  if (!target) throw new Error('Choose a valid dispatch target.');
  const team = parseTeam(data.team);
  const role = target === 'orchestrate' ? 'orchestrator' : target;
  const member = team[role];
  if (!member || member.agent !== input.agent || (input.model && input.model !== member.model)) {
    throw new Error('The dispatch agent and model must match the selected team slot.');
  }
  return { ...input, model: member.model, role, target, team };
}

function parseTeam(value: unknown): Team {
  const roles = ['orchestrator', ...workerRoles] as const;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !roles.some(role => role === key))) throw new Error('Choose a valid team lineup.');
  const lineup = value as Record<string, unknown>;
  const team: Partial<Record<keyof Team, TeamMember>> = {};
  for (const role of roles) {
    const slot = lineup[role];
    if (role !== 'orchestrator' && slot == null) continue;
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)
      || Object.keys(slot).some(key => key !== 'agent' && key !== 'model')) throw new Error('Choose a valid agent for ' + role + '.');
    const { agent, model } = slot as Partial<TeamMember>;
    if (!agent || !agents.includes(agent)) throw new Error('Choose a valid agent for ' + role + '.');
    if (model != null && !isModelId(model)) throw new Error('Invalid model ID for ' + role + '.');
    team[role] = { agent, model: model ?? undefined };
  }
  return team as Team;
}

export async function startServer(options: { host?: string; port?: number; token?: string; store?: Store } = {}) {
  const { host = '127.0.0.1', port = 4310, store = new Store() } = options;
  const token = process.env.CPROC_TOKEN || options.token;
  const local = loopback.has(host);
  if (!local && !token) throw new Error('A Bearer token is required when listening beyond loopback.');
  const expected = token ? digest('Bearer ' + token) : undefined;
  const dispatcher = new Dispatcher(store.dirs.central);
  const snapshot = () => {
    const data = store.snapshot();
    return { ...data, activeRuns: data.activeRuns.map(run => ({ ...run, stoppable: dispatcher.owns(run.id) })) };
  };
  const streams = new Set<ServerResponse>();
  let last = '', revision = 0, ticks = 0;
  const update = () => {
    if (!streams.size) return;
    const current = JSON.stringify(snapshot());
    if (current !== last) {
      last = current;
      revision++;
      for (const res of streams) {
        if (res.writableLength > 64 * 1024) res.end();
        else res.write('event: update\ndata: ' + JSON.stringify({ revision }) + '\n\n');
      }
    } else if (++ticks % 10 === 0) for (const res of streams) res.write(': keep-alive\n\n');
  };
  const timer = setInterval(() => {
    void store.refreshQuotas();
    update();
  }, 1500);
  timer.unref();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const authority = req.headers.host;
      const origin = authority && 'http://' + authority;
      if (!origin || (local && !loopback.has(new URL(origin).hostname.replace(/^\[|\]$/g, '')))) {
        return json(res, 403, { error: 'Invalid host.' });
      }
      if (req.headers.origin && req.headers.origin !== origin && req.headers.origin !== 'https://' + authority) {
        return json(res, 403, { error: 'Cross-origin requests are disabled.' });
      }
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { error: 'Invalid URL.' });
      const url = new URL(req.url, origin);
      const path = url.pathname;
      const get = req.method === 'GET';
      const post = req.method === 'POST';
      if (path.startsWith('/api/')) {
        if (expected && !timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          return json(res, 401, { error: 'Bearer token required.' });
        }
        if (get && path === '/api/status') return json(res, 200, store.status());
        if (get && path === '/api/snapshot') return json(res, 200, snapshot());
        if (get && path === '/api/models') return json(res, 200, store.models());
        if (get && path === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          streams.add(res);
          res.on('close', () => streams.delete(res));
          res.write('event: update\ndata: ' + JSON.stringify({ revision }) + '\n\n');
          return;
        }
        if (get && path === '/api/task-log') {
          const path = url.searchParams.get('path');
          const output = path && taskLog(store.dirs.antigravity, path, url.searchParams.get('session') ?? undefined);
          return typeof output === 'string' && path ? json(res, 200, { output }) : json(res, 404, { error: 'Task log is unavailable.' });
        }
        if (post && path === '/api/run') {
          const input = await runInput(req);
          if (!input || !store.projects().includes(input.cwd) || (input.resume && store.detail(input.agent, input.resume)?.cwd !== input.cwd)) {
            return json(res, 400, { error: 'Choose a known workspace and provide a prompt. Continued sessions must match the workspace and friend.' });
          }
          const started = dispatcher.start(input);
          void started.finished.catch(() => {});
          store.refresh(true);
          return json(res, 202, started.run);
        }
        const session = path.match(/^\/api\/sessions\/(antigravity|codex|claude|grok)\/([^/]+)$/);
        if (get && session) {
          const detail = store.detail(session[1], decodeURIComponent(session[2]));
          return detail ? json(res, 200, detail) : json(res, 404, { error: 'Session not found.' });
        }
        const run = path.match(/^\/api\/runs\/([\da-f-]{36})\/(log|stop)$/i);
        if (run && get && run[2] === 'log') {
          const output = dispatcher.logs(run[1]);
          return output === undefined ? json(res, 404, { error: 'Run log not found.' }) : json(res, 200, { output });
        }
        if (run && post && run[2] === 'stop') {
          return dispatcher.stop(run[1]) ? json(res, 202, { stopped: true }) : json(res, 404, { error: 'No running dashboard order with that ID.' });
        }
      } else if (get && path === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      } else if (get && Object.hasOwn(staticFiles, path)) {
        const [name, type] = staticFiles[path];
        const html = readText(fileURLToPath(new URL('../web/' + name, import.meta.url)), 256 * 1024, webRoot);
        if (html !== undefined) {
          res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
          res.end(html);
          return;
        }
      }
      json(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (!res.headersSent) json(res, 400, { error: error instanceof Error ? error.message : 'Request failed.' });
      else res.end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { clearInterval(timer); throw error; }
  void store.refreshQuotas();
  void store.refreshModels();
  return {
    server,
    close: async () => {
      clearInterval(timer);
      const stopped = dispatcher.stopAll();
      for (const res of streams) res.end();
      await Promise.all([stopped, new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))]);
    },
  };
}
