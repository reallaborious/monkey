import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function listScripts() {
  return readdirSync(ROOT).filter((f) => f.endsWith('.user.js')).sort();
}

export function readScript(file) {
  return readFileSync(join(ROOT, file), 'utf8');
}

export const META_RE = /\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/;

export function parseMeta(code) {
  const m = code.match(META_RE);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split('\n')) {
    const mm = line.match(/^\s*\/\/\s*@([\w:-]+)\s*(.*?)\s*$/);
    if (!mm) continue;
    (meta[mm[1]] ??= []).push(mm[2]);
  }
  return meta;
}

export function stripMeta(code) {
  return code.replace(META_RE, '');
}

/**
 * Make the @name suffix follow the authoritative @version tag.
 * Existing title text is preserved; an old numeric version suffix is replaced.
 */
export function setNameVersion(code, version) {
  if (!/^\d+(?:\.\d+)*$/.test(version ?? '')) {
    throw new Error('cannot synchronize @name with invalid @version "' + (version ?? 'missing') + '"');
  }

  const nameMatch = code.match(/^[ \t]*\/\/[ \t]*@name[ \t]+([^\r\n]*)$/m);
  if (!nameMatch) return code;

  const currentName = nameMatch[1].trimEnd();
  const baseName = currentName.replace(/\s+\d+(?:\.\d+)*$/, '');
  const nextName = baseName + ' ' + version;
  if (nextName === currentName) return code;

  return code.replace(
    /^([ \t]*\/\/[ \t]*@name[ \t]+)[^\r\n]*$/m,
    (_line, prefix) => prefix + nextName,
  );
}

// Ignore @version and its mirrored @name suffix when comparing script contents,
// so automatic version/name synchronization does not cause another version bump.
export function stripVersion(code) {
  return code
    .replace(/^([ \t]*\/\/[ \t]*@version[ \t]+)[^\r\n]+/m, '$1')
    .replace(/^([ \t]*\/\/[ \t]*@name[ \t]+)(.*?)[ \t]+\d+(?:\.\d+)*[ \t]*$/m, '$1$2');
}

/** Increment @version and synchronize the trailing @name version after the tag is updated. */
export function bumpVersion(code) {
  const old = parseMeta(code)?.version?.[0];
  if (!old || !/^\d+(?:\.\d+)*$/.test(old)) return code;
  const parts = old.split('.');
  parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
  const next = parts.join('.');
  const updated = code
    .replace(/^(\/\/ @version\s+).*$/m, '$1' + next)
    .replace(new RegExp('(\\bVERSION\\s*=\\s*[\'"])' + old.replace(/\./g, '\\.') + '([\'"])'), '$1' + next + '$2');
  return setNameVersion(updated, next);
}

/** Turn a @match pattern into a concrete URL usable as the jsdom page URL. */
export function sampleUrl(pattern) {
  let u = pattern.replace(/^\*:\/\//, 'https://');
  u = u.replace(/^(https?:\/\/)\*\./, '$1www.');
  u = u.replace(/\*/g, '');
  return u;
}
