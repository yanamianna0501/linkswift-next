import { isPortableBasename, isRelativePath } from '@linkswift/protocol';
import type { Provider } from '@linkswift/protocol';
import type { SubdirTemplate } from './settings';
import type { Selection } from '../adapters';

const encoder = new TextEncoder();

function truncate(value: string, budget: number) {
  let prefix = '';
  for (const character of value) {
    budget -= encoder.encode(character).length;
    if (budget < 0) break;
    prefix += character;
  }
  return prefix;
}

function component(raw: string, suffix = '') {
  if (!raw || !raw.isWellFormed() || /[/\\]/.test(raw) || /^[a-z]:/i.test(raw) || /^\.{1,2} *$/.test(raw)) return;
  const name = raw.normalize('NFC').replace(/[<>:"|?*\p{Cc}]/gu, '_').replace(/[. ]+$/, '');
  if (!name) return;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  // Let the v1 validator identify reserved device names, including superscripts.
  const base = stem.split('.', 1)[0].trimEnd();
  const prefix = base && encoder.encode(base).length <= 255 && !isPortableBasename(base) ? '_' : '';
  const budget = 255 - encoder.encode(prefix + suffix).length;
  const ext = truncate(extension, budget - encoder.encode(String.fromCodePoint(stem.codePointAt(0)!)).length);
  const result = prefix + truncate(stem, budget - encoder.encode(ext).length) + suffix + ext;
  const clean = result.replace(/[. ]+$/, '');
  return isPortableBasename(clean) ? clean : undefined;
}

function portable(raw: string, first: boolean) {
  const value = component(raw);
  return first && value?.toLowerCase() === '.linkswift-parts' ? '_' + value : value;
}

export function selectionDate(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

type FilePath = Pick<Selection, 'name' | 'relativePath'>;

export function directory(file: FilePath, prefix: string[] = []) {
  const parts = file.relativePath?.split(/[/\\]/).map((part, i) => portable(part, i === 0));
  if (parts?.some((part) => !part)) return null;
  const relativePath = prefix.length ? [...prefix, ...(parts ?? [])].join('/') : parts?.join('/');
  return relativePath === undefined || isRelativePath(relativePath) ? relativePath : null;
}

// Each selection gets its own namespace. Collision suffixes precede the
// extension and count towards the same UTF-8 limit as the original name.
export class Destinations {
  private used = new Set<string>();
  private next = new Map<string, number>();
  private directories = new Map<string, string>();

  private readonly prefix: string[];

  constructor(template: SubdirTemplate = 'none', provider?: Provider, date = selectionDate()) {
    const parts = template === 'none' ? [] : template === 'date' ? [date] :
      template === 'provider' ? [provider] : [provider, date];
    this.prefix = parts.map((part, index) => {
      const safe = part && portable(part, index === 0);
      if (!safe) throw new Error('Invalid archive directory');
      return safe;
    });
  }

  directory(file: FilePath) {
    return directory(file, this.prefix);
  }

  private reserve(parent: string, base: string) {
    const key = (value: string) => parent + '/' + value.normalize('NFC').toLowerCase();
    let name = base;
    const original = key(name);
    let number = this.next.get(original) ?? 2;
    while (this.used.has(key(name))) {
      const candidate = component(base, ' (' + number++ + ')');
      if (!candidate) return;
      name = candidate;
    }
    this.next.set(original, number);
    this.used.add(key(name));
    return name;
  }

  allocate<T extends FilePath>(file: T, relativePath = this.directory(file)) {
    const base = portable(file.name, !relativePath);
    if (!base || relativePath === null) return;
    let parent = '';
    const parts: string[] = [];
    for (const part of relativePath?.split('/') ?? []) {
      const key = parent + '/' + part.toLowerCase();
      const folder = this.directories.get(key) ?? this.reserve(parent, part);
      if (!folder) return;
      this.directories.set(key, folder);
      parts.push(folder);
      parent += '/' + folder.toLowerCase();
    }
    const path = parts.join('/');
    if (path && !isRelativePath(path)) return;
    const name = this.reserve(parent, base);
    if (name) return { ...file, name, relativePath: path || undefined };
  }
}
