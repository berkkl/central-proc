#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const args = process.argv.slice(2);
const [major, minor] = process.versions.node.split('.').map(Number);
const utf8 = { type: 'string' };
const flag = { type: 'boolean' };
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ');
if (major < 22 || (major === 22 && minor < 6)) {
  console.error('Central Proc requires Node.js 22.6 or newer.');
  process.exitCode = 1;
} else if (!process.features.typescript && !process.execArgv.includes('--experimental-strip-types')) {
  // Node 22.6–22.17 and 23.0–23.5 require an explicit opt-in for .ts imports.
  const entry = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, ['--experimental-strip-types', entry, ...args], { stdio: 'inherit', windowsHide: true });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 130 : 1); });
} else {
  try { await main(); } catch (error) {
    console.error('cproc: ' + error.message);
    process.exitCode = 1;
  }
}

async function main() {
  const { roots } = await import('../src/config.ts');
  const { isAgentId } = await import('../src/types.ts');
  const { Store } = await import('../src/engine/store.ts');
  const { burn } = await import('../src/engine/usage.ts');
  const { Dispatcher } = await import('../src/engine/dispatcher.ts');
  const { readText } = await import('../src/utils/jsonl.ts');
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';
  if (args.includes('--help') || args.includes('-h') || command === 'help') {
    console.log('Usage\n  cproc [serve] [--port 4310] [--host 127.0.0.1] [--token TOKEN] [--no-open]\n  cproc status [--json]\n  cproc doctor\n  cproc run <agent> [--cwd DIR] (--brief FILE | --prompt TEXT) [--out FILE] [--model MODEL] [--role LABEL] [--parent ID] [--resume ID] [--permission safe|auto|yolo]');
    return;
  }
  if (command === 'doctor') {
    parseArgs({ args });
    const store = new Store();
    const { friends } = store.status(undefined, false);
    console.log('Central Proc doctor');
    console.log('Node.js ' + process.versions.node + ' · Ready');
    console.log('Global friends file · ' + clean(resolve(store.dirs.central, 'friends.json')));
    for (const friend of friends) {
      console.log(clean(friend.displayName) + ' (' + friend.agent + ') · ' + (friend.enabled ? '' : 'Disabled · ')
        + (friend.binaryPath ? 'Ready · ' + clean(friend.binaryPath) : 'Not found on PATH')
        + ' · ' + friend.sessionCount + (friend.sessionCount === 1 ? ' session' : ' sessions'));
      if (!friend.installed) console.log('  Install ' + clean(friend.command) + ', then run it in a terminal and follow its sign-in prompts.');
    }
    const example = friends.find(friend => friend.enabled && friend.installed)?.agent ?? '<agent>';
    console.log('\nLaunch dashboard  cproc serve');
    console.log('Launch an order   cproc run ' + example + ' --prompt "Hello"');
    console.log('Add a friend      Open Friends & Setup → + Add Friend, or edit the global friends file above.');
    return;
  }
  if (command === 'status') {
    const { values } = parseArgs({ args, options: { json: flag } });
    const store = new Store();
    await Promise.all([store.refreshQuotas(), ...(values.json ? [store.refreshModels()] : [])]);
    const status = store.status();
    if (values.json) return console.log(JSON.stringify(status, null, 2));
    const compact = tokens => Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(tokens);
    const rows = status.friends.map(friend => [
      clean(friend.displayName), !friend.enabled ? 'Disabled' : !friend.installed ? 'Missing' : friend.active ? 'Active' : 'Idle',
      clean(friend.model) || '—', compact(burn(friend.windows['5h'])), compact(burn(friend.windows['7d'])),
      '~$' + friend.windows['5h'].costUsd.toFixed(2), '~$' + friend.windows['7d'].costUsd.toFixed(2),
      friend.cacheHit['5h'] == null ? '—' : Math.round(friend.cacheHit['5h'] * 100) + '%',
      friend.quotas.map(quota => {
        const minutes = quota.resetsAt && Math.ceil((quota.resetsAt - Date.now()) / 60_000);
        const reset = minutes ? ' (reset ' + (minutes >= 60 ? Math.ceil(minutes / 60) + 'h' : minutes + 'm') + ')' : '';
        return clean(quota.label) + ' ' + Math.round(quota.remaining) + '%' + reset;
      }).join(', ') || '—',
    ]);
    const table = [['Friend', 'Status', 'Model', '5h tokens', '7d tokens', '5h est.$', '7d est.$', '5h cache', 'Quota remaining'], ...rows];
    const widths = table[0].map((_, i) => table.reduce((max, row) => Math.max(max, row[i].length), 0));
    console.log('Central Proc\n' + table.map(row => row.map((cell, i) => i === row.length - 1 ? cell : cell.padEnd(widths[i])).join('  ')).join('\n'));
    for (const run of status.activeRuns) console.log('Active order · ' + run.agent + ' · ' + clean(basename(run.cwd)) + ' · ' + run.id.slice(0, 8));
    const ranking = status.recommendedNext.map(item => item.agent + (item.remaining == null ? '' : ' ' + Math.round(item.remaining) + '%') + (item.idle ? '' : ' (busy)'));
    console.log('Headroom order · ' + (ranking.join(' → ') || 'No installed, enabled friends'));
    return;
  }
  if (command === 'run') {
    const agent = args.shift();
    if (!isAgentId(agent)) throw new Error('Choose a valid agent ID. Run cproc doctor to list configured friends.');
    const { values } = parseArgs({ args, options: {
      cwd: utf8, brief: utf8, prompt: utf8, out: utf8, model: utf8, role: utf8, parent: utf8, resume: utf8, permission: utf8,
    } });
    if ((values.brief === undefined) === (values.prompt === undefined)) throw new Error('Provide exactly one of --brief or --prompt.');
    const cwd = resolve(values.cwd || process.cwd());
    const prompt = values.brief ? readText(resolve(cwd, values.brief), 256 * 1024) : values.prompt;
    if (!prompt?.trim()) throw new Error('Provide a non-empty prompt or a readable brief up to 256 KiB.');
    if (values.permission && !['safe', 'auto', 'yolo'].includes(values.permission)) throw new Error('Permission must be safe, auto, or yolo.');
    const dirs = roots();
    const store = values.resume ? new Store(cwd, dirs) : undefined;
    const dispatcher = new Dispatcher(dirs.central, (agent, id) => store?.session(agent + ':' + id));
    const { run, finished } = dispatcher.start({ ...values, agent, cwd, prompt },
      (chunk, stderr) => (stderr ? process.stderr : process.stdout).write(chunk));
    const stop = () => dispatcher.stop(run.id);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const result = await finished;
      process.exitCode = result.phase === 'stopped' ? 130 : result.phase === 'done' ? 0 : result.exitCode || 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return;
  }
  if (command !== 'serve') throw new Error('Unknown command. Run cproc --help.');
  const { values } = parseArgs({ args, options: { host: utf8, port: utf8, token: utf8, 'no-open': flag } });
  const port = values.port === undefined ? 4310 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be an integer from 0 through 65535.');
  const host = values.host || '127.0.0.1';
  const { startServer } = await import('../src/server.ts');
  const { server, close } = await startServer({ host, port, token: values.token });
  const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? '[' + host + ']' : host;
  const url = 'http://' + address + ':' + server.address().port;
  console.log('Central Proc is serving at ' + url);
  const stop = () => void close().catch(error => { console.error(error.message); process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (!values['no-open']) {
    const opener = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
      : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
    const browser = spawn(opener[0], opener.slice(1), { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => {});
    browser.unref();
  }
}
