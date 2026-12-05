import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseJson, readText } from './jsonl.ts';

export function localStat(file: string) {
  try { return lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function atomicWrite(file: string, data: string, validate?: () => void) {
  const temp = join(dirname(file), '.cproc-' + randomUUID() + '.tmp');
  validate?.();
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    validate?.();
    renameSync(temp, file);
  } finally {
    try { unlinkSync(temp); } catch { /* The successful rename consumed the temporary file. */ }
  }
}

export function readLocalJson(root: string, name: string) {
  const file = join(root, name);
  if (!localStat(file)) return {};
  const text = readText(file, 1024 * 1024, root, true);
  return text === undefined ? undefined : parseJson(text);
}

export function writeLocalJson(root: string, name: string, value: unknown) {
  const file = join(root, name);
  const data = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(data) > 1024 * 1024) throw new Error(name + ' exceeds 1 MiB.');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const existing = localStat(file);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error(name + ' must be a regular local file.');
  atomicWrite(file, data);
}
