import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isAgentId, isBuiltinAgent } from './types.ts';
import type { Agent, BuiltinAgent, CustomCliConfig, Friend } from './types.ts';
import { credentialPath, readJson } from './utils/jsonl.ts';
import { isModelId } from '../web/shared.js';
import { pricingOverrides } from './pricing.ts';

export const defaults: Record<BuiltinAgent, Friend> = {
  antigravity: { displayName: 'Antigravity', role: 'orchestrator', color: '#1f8a70', enabled: true, extraArgs: [], isOrchestrator: true },
  codex: { displayName: 'Codex', role: 'coder', color: '#d96b38', enabled: true, extraArgs: [], isOrchestrator: false },
  claude: { displayName: 'Claude Code', role: 'reviewer', color: '#e9b44c', enabled: true, extraArgs: [], isOrchestrator: false },
  grok: { displayName: 'Grok', role: 'scout', color: '#a688fa', enabled: true, extraArgs: [], isOrchestrator: false },
};

const projectFields = ['displayName', 'role', 'color', 'enabled', 'isOrchestrator', 'defaultModel'] as const;
const globalFields = [...projectFields, 'extraArgs', 'quotaCommand', 'cli', 'pricing'];
const cliLists = ['args', 'safeArgs', 'autoArgs', 'yoloArgs'] as const;
const cliFlags = ['promptFlag', 'modelFlag', 'cwdFlag', 'resumeFlag'] as const;
const cliFields = ['command', 'promptMode', 'models', 'sessionsDir', ...cliLists, ...cliFlags];
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const control = /[\x00-\x1f\x7f]/;
const shell = /[;&|<>"'%!^$\x60*?]/;
const colorHex = /^#[\da-f]{6}$/i;
type Profile = Pick<Friend, typeof projectFields[number]>;
type ObjectRow = Record<string, unknown>;

const object = (value: unknown): value is ObjectRow => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 120 && !control.test(value);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;

function cleanPath(value: string) {
  return isAbsolute(value) && !credentialPath(value)
    && (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(value));
}

function executable(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !control.test(value) && !shell.test(value)
    && (/^[\w][\w.-]*$/.test(value) || cleanPath(value)) && /[^.\\/\s]$/.test(value);
}

function list(value: unknown, valid: (item: string) => boolean) {
  const items = strings(value);
  return items && items.length <= 128 && items.every(valid) ? items : undefined;
}

const argument = (value: string) => value.length <= 4096 && !control.test(value) && !shell.test(value);
const flag = (value: unknown): value is string => typeof value === 'string' && /^-{1,2}[a-z\d][a-z\d_-]*$/i.test(value);

function customCli(value: unknown): CustomCliConfig {
  if (!object(value) || Object.keys(value).some(key => !cliFields.includes(key)) || !executable(value.command)) {
    throw new Error('CLI command must be an executable name or an absolute local path.');
  }
  const cli: CustomCliConfig = { command: value.command };
  if (value.promptMode !== undefined) {
    if (value.promptMode !== 'stdin' && value.promptMode !== 'arg' && value.promptMode !== 'flag') throw new Error('Invalid prompt mode.');
    cli.promptMode = value.promptMode;
  }
  for (const key of cliFlags) {
    const val = value[key];
    if (val === undefined) continue;
    if (!flag(val)) throw new Error('Invalid CLI flag: ' + key);
    cli[key] = val;
  }
  if (cli.promptMode === 'flag' && !cli.promptFlag) throw new Error('Flag prompt mode requires a prompt flag.');
  for (const key of cliLists) {
    if (value[key] === undefined) continue;
    const args = list(value[key], argument);
    if (!args) throw new Error('Unsafe or invalid CLI arguments: ' + key);
    cli[key] = args;
  }
  if (value.models !== undefined) {
    const models = list(value.models, isModelId);
    if (!models) throw new Error('Invalid CLI model list.');
    cli.models = models;
  }
  if (value.sessionsDir !== undefined) {
    const dir = value.sessionsDir;
    if (typeof dir !== 'string' || !argument(dir) || !cleanPath(dir)) throw new Error('Sessions directory must be an absolute local path.');
    cli.sessionsDir = dir;
  }
  return cli;
}

function safeProfile(config: ObjectRow, fallback: Profile): Profile {
  return {
    displayName: text(config.displayName) ? config.displayName : fallback.displayName,
    role: text(config.role) ? config.role : fallback.role,
    color: typeof config.color === 'string' && colorHex.test(config.color) ? config.color : fallback.color,
    defaultModel: isModelId(config.defaultModel) ? config.defaultModel : fallback.defaultModel,
    enabled: typeof config.enabled === 'boolean' ? config.enabled : fallback.enabled,
    isOrchestrator: typeof config.isOrchestrator === 'boolean' ? config.isOrchestrator : fallback.isOrchestrator,
  };
}

function globalConfig(dir: string, forWrite = false) {
  const file = join(dir, 'friends.json');
  const global = readJson(file, dir);
  if (global) return global as ObjectRow;
  if (forWrite && existsSync(file)) throw new Error('Global friends.json is unreadable or invalid.');
  if (!forWrite) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch { /* The viewer also works with a read-only home. */ }
  }
  return { ...defaults } as ObjectRow;
}

export function configuredFriends(dir: string): Record<Agent, Friend> {
  const global = globalConfig(dir);
  const config: Record<Agent, Friend> = Object.create(null);
  for (const id of new Set([...Object.keys(defaults), ...Object.keys(global)])) {
    if (!isAgentId(id)) continue;
    const raw = global[id];
    const row = object(raw) ? raw : {};
    const builtin = isBuiltinAgent(id);
    let cli: CustomCliConfig | undefined;
    if (!builtin) {
      try { cli = customCli(row.cli); } catch { continue; }
    }
    const fallback = builtin ? defaults[id] : { displayName: id, role: 'agent', color: '#6ca99a', enabled: true, isOrchestrator: false };
    let pricing: Friend['pricing'];
    try { if (row.pricing !== undefined) pricing = pricingOverrides(row.pricing); } catch { /* Use default rates for invalid overrides. */ }
    config[id] = { ...safeProfile(row, fallback), extraArgs: strings(row.extraArgs) ?? [], quotaCommand: strings(row.quotaCommand), cli, pricing };
  }
  return config;
}

export function friends(dir: string, cwd: string, configured = configuredFriends(dir)): Record<Agent, Friend> {
  const project = readJson(join(cwd, '.central-proc.json'), cwd);
  const overrides = object(project?.friends) ? project.friends : project;
  const config: Record<Agent, Friend> = Object.create(null);
  let preferred: Agent | undefined;
  for (const [id, friend] of Object.entries(configured)) {
    const override = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined;
    const profile = object(override) ? safeProfile(override, friend) : friend;
    config[id] = { ...friend, ...profile, enabled: friend.enabled && profile.enabled };
    if (!preferred && config[id].enabled && object(override) && override.isOrchestrator === true) preferred = id;
  }
  preferred ??= Object.keys(config).find(id => config[id].enabled && config[id].isOrchestrator && configured[id].isOrchestrator);
  for (const [id, friend] of Object.entries(config)) friend.isOrchestrator = id === preferred;
  return config;
}

function rejectReserved(value: unknown) {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== 'object') continue;
    for (const [key, child] of Object.entries(item)) {
      if (reserved.has(key)) throw new Error('Reserved configuration key.');
      pending.push(child);
    }
  }
}

function saveGlobal(dir: string, config: ObjectRow) {
  const data = JSON.stringify(config, null, 2) + '\n';
  if (Buffer.byteLength(data) > 1024 * 1024) throw new Error('Global friends configuration exceeds 1 MiB.');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, 'friends-' + randomUUID() + '.tmp');
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
  try { renameSync(temp, join(dir, 'friends.json')); } finally {
    try { unlinkSync(temp); } catch { /* The successful rename consumed the temporary file. */ }
  }
}

export function updateFriend(dir: string, input: unknown) {
  if (!object(input) || !isAgentId(input.id)) throw new Error('Invalid friend ID.');
  rejectReserved(input);
  const { id, ...patch } = input;
  if (!Object.keys(patch).length || Object.keys(patch).some(key => !globalFields.includes(key))) throw new Error('Unknown or missing friend fields.');
  for (const key of ['displayName', 'role']) if (Object.hasOwn(patch, key) && !text(patch[key])) throw new Error('Invalid ' + key + '.');
  for (const key of ['enabled', 'isOrchestrator']) {
    if (Object.hasOwn(patch, key) && typeof patch[key] !== 'boolean') throw new Error('Invalid ' + key + '.');
  }
  if (Object.hasOwn(patch, 'color') && (typeof patch.color !== 'string' || !colorHex.test(patch.color))) throw new Error('Use a hex color such as #6ca99a.');
  if (Object.hasOwn(patch, 'defaultModel') && patch.defaultModel !== null && !isModelId(patch.defaultModel)) throw new Error('Invalid default model ID.');
  if (Object.hasOwn(patch, 'extraArgs') && !list(patch.extraArgs, argument)) throw new Error('Unsafe or invalid extra arguments.');
  if (Object.hasOwn(patch, 'pricing') && patch.pricing !== null) patch.pricing = pricingOverrides(patch.pricing);
  if (Object.hasOwn(patch, 'quotaCommand') && patch.quotaCommand !== null) {
    const hook = list(patch.quotaCommand, argument);
    if (!hook || !executable(hook[0])) throw new Error('Invalid quota command.');
  }
  const config = globalConfig(dir, true);
  const previous = Object.hasOwn(config, id) && object(config[id]) ? config[id] : {};
  if (isBuiltinAgent(id)) {
    if (Object.hasOwn(patch, 'cli')) throw new Error('Built-in friends use their native adapter.');
  } else patch.cli = customCli(Object.hasOwn(patch, 'cli') ? patch.cli : previous.cli);
  const next = { ...previous, ...patch };
  if (next.defaultModel === null) delete next.defaultModel;
  if (next.quotaCommand === null) delete next.quotaCommand;
  if (next.pricing === null) delete next.pricing;
  config[id] = next;
  saveGlobal(dir, config);
  return id;
}

export function removeFriend(dir: string, id: unknown) {
  if (!isAgentId(id)) throw new Error('Invalid friend ID.');
  if (isBuiltinAgent(id)) throw new Error('Built-in friends can be disabled.');
  const config = globalConfig(dir, true);
  if (!Object.hasOwn(config, id)) return false;
  delete config[id];
  saveGlobal(dir, config);
  return true;
}
