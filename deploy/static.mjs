import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function requestPath(target) {
  const raw = target.split('?')[0];
  if (!raw.startsWith('/') || /%2f|%5c/i.test(raw)) return null;
  try {
    const path = decodeURIComponent(raw);
    if (!/^\/[A-Za-z0-9/_.-]*$/.test(path) || path.includes('//') ||
        path.split('/').some(segment => segment === '.' || segment === '..')) return null;
    return path;
  } catch {
    return null;
  }
}

function inside(root, file) {
  const path = relative(root, file);
  return path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

export async function staticFile(root, path) {
  const candidate = resolve(root, path === '/' ? 'index.html' : '.' + path);
  if (!inside(root, candidate)) throw new Error('Invalid asset path');
  const actual = await realpath(candidate);
  if (!inside(root, actual) || !(await stat(actual)).isFile()) throw new Error('Invalid asset file');
  return actual;
}
