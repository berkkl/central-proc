import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

// Vendor records change independently of Central Proc. Normalize their fields at adapter boundaries.
export type Row = Record<string, any>;
const logLimit = 8 * 1024 * 1024;
export const credentialPath = (path: string) => /(?:^|[\\/])(?:auth\.json|\.credentials\.json|\.?credentials|\.?secrets?|\.ssh|\.aws|\.git|\.env(?:\.[^\\/:]*)?)[ .]*(?:[\\/:]|$)/i.test(path);

export function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export function entries(dir: string) {
  try {
    if (credentialPath(dir) || credentialPath(realpathSync(dir))) return [];
    return readdirSync(dir, { withFileTypes: true }).filter(entry => !credentialPath(entry.name));
  } catch { return []; }
}

export function readFile<T>(file: string, read: (fd: number, size: number) => T, root?: string, exact = false): T | undefined {
  try {
    if (credentialPath(file)) return;
    const canonical = realpathSync(file);
    const base = root && realpathSync(root);
    if (credentialPath(canonical) || (base && !within(base, canonical))
      || (exact && root && base && relative(root, file) !== relative(base, canonical))) return;
    const initial = lstatSync(file);
    if (!initial.isFile() || initial.nlink !== 1) return;
    const fd = openSync(canonical, 'r');
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== initial.ino || opened.dev !== initial.dev || opened.nlink !== 1
        || realpathSync(file) !== canonical) return;
      return read(fd, opened.size);
    } finally { closeSync(fd); }
  } catch { return; }
}

function slice(fd: number, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  return buffer.toString('utf8', 0, readSync(fd, buffer, 0, length, start));
}

export function readText(file: string, max = 256 * 1024, root?: string, exact = false): string | undefined {
  return readFile(file, (fd, size) => size <= max ? slice(fd, 0, size) : undefined, root, exact);
}

export function readTail(file: string, max: number, root: string, exact = false): string | undefined {
  return readFile(file, (fd, size) => slice(fd, Math.max(0, size - max), Math.min(size, max)), root, exact);
}

export function readHead(file: string, max: number, root: string, exact = false): string | undefined {
  return readFile(file, (fd, size) => slice(fd, 0, Math.min(size, max)), root, exact);
}

export function parseJson(value: string): Row | undefined {
  try {
    const data = JSON.parse(value.replace(/^\uFEFF/, ''));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Includes incomplete lines from active writers. */ }
}

export function readJson(file: string, root?: string): Row | undefined {
  const text = readText(file, 1024 * 1024, root);
  return text === undefined ? undefined : parseJson(text);
}

export function readJsonl(file: string, root?: string, headLimit = 128 * 1024): Row[] | undefined {
  return readFile(file, (fd, size) => {
    let data: string;
    if (size <= logLimit + headLimit) data = slice(fd, 0, size);
    else {
      const head = slice(fd, 0, headLimit);
      const tail = slice(fd, size - logLimit - 1, logLimit + 1);
      data = head.slice(0, Math.max(0, head.lastIndexOf('\n') + 1))
        + tail.slice(tail.indexOf('\n') < 0 ? tail.length : tail.indexOf('\n') + 1);
    }
    return data.split('\n').flatMap(line => {
      const row = parseJson(line);
      return row ? [row] : [];
    });
  }, root);
}

export const stamp = (file: string) => {
  try {
    const s = lstatSync(file);
    return s.isFile() ? s : undefined;
  } catch { return; }
};

export class SessionCache<T> {
  private values = new Map<string, { stamp: string; data: T }>();

  get(files: string[], parse: (mtime: number) => T | undefined, scope = ''): T | undefined {
    const key = scope + '\0' + files[0];
    const stats = files.map(stamp);
    const signature = stats.map(s => s ? s.mtimeMs + ':' + s.size : '-').join('|');
    const previous = this.values.get(key);
    if (previous?.stamp === signature) return previous.data;
    const data = parse(Math.max(0, ...stats.map(s => s?.mtimeMs ?? 0)));
    if (data === undefined) return previous?.data;
    this.values.set(key, { stamp: signature, data });
    if (this.values.size > 10_000) this.values.delete(this.values.keys().next().value!);
    return data;
  }
}
