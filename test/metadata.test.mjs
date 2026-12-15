import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { listScripts, readScript, parseMeta, stripMeta } from '../scripts/lib.mjs';

const VALID_GRANTS = new Set([
  'none', 'unsafeWindow', 'window.close', 'window.focus', 'window.onurlchange',
  'GM_info', 'GM_getValue', 'GM_setValue', 'GM_deleteValue', 'GM_listValues',
  'GM_addValueChangeListener', 'GM_removeValueChangeListener',
  'GM_addStyle', 'GM_addElement', 'GM_setClipboard', 'GM_xmlhttpRequest',
  'GM_openInTab', 'GM_notification', 'GM_registerMenuCommand',
  'GM_unregisterMenuCommand', 'GM_download', 'GM_getResourceText',
  'GM_getResourceURL', 'GM_log', 'GM_cookie',
]);

const files = listScripts();
const names = new Map();
const iconsBySite = new Map();

test('repo has scripts', () => {
  assert.ok(files.length > 0, 'no *.user.js files found');
});

for (const file of files) {
  const code = readScript(file);
  const meta = parseMeta(code);
  const site = (meta?.name?.[0] ?? '').split(':')[0];
  const icon = meta?.icon?.[0] ?? '';

  if (!iconsBySite.has(site)) iconsBySite.set(site, icon);

  test(file + ': @icon is a base64 image', () => {
    assert.match(icon, /^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*$/i, '@icon must be a base64 image data URI');
  });

  test(file + ': @icon matches the other ' + site + ' scripts', () => {
    assert.equal(icon, iconsBySite.get(site), 'all ' + site + ' scripts must use the same icon');
  });

  test(file + ': file name is kebab-case', () => {
    assert.match(file, /^[a-z0-9]+(-[a-z0-9]+)*\.user\.js$/);
  });

  test(file + ': @name ends with the exact @version', () => {
    const name = meta?.name?.[0] ?? '';
    const version = meta?.version?.[0] ?? '';
    const match = name.match(/^(.*) (\d+(?:\.\d+)*)$/);
    assert.ok(match, '@name "' + name + '" must end with a numeric script version');
    assert.equal(match[2], version, '@name version suffix must match @version "' + version + '"');
  });

  test(file + ': @name is "Site: Two Words <version>"', () => {
    const name = meta?.name?.[0] ?? '';
    const match = name.match(/^(.*) (\d+(?:\.\d+)*)$/);
    const title = match?.[1] ?? '';
    assert.match(
      title,
      /^[A-Z][A-Za-z0-9]*(?: [A-Z][A-Za-z0-9]*)*: [A-Z][A-Za-z0-9]*(?: [A-Z][A-Za-z0-9]*)?$/,
      '@name "' + name + '" must use a site name and a description of at most 2 words before its version suffix',
    );
  });

  test(file + ': file name begins with the site name', () => {
    const site = (meta?.name?.[0] ?? '').split(':')[0].toLowerCase().replace(/ /g, '-');
    assert.ok(site, '@name has no site part');
    assert.ok(file.startsWith(site + '-'), 'file name must begin with "' + site + '-"');
  });

  test(file + ': metadata block', () => {
    assert.ok(meta, 'missing ==UserScript== block');
    assert.ok(meta.name?.[0], '@name missing');
    assert.ok(meta.namespace?.[0], '@namespace missing');
    assert.match(meta.version?.[0] ?? '', /^\d+(\.\d+)*$/, '@version missing or malformed');
    assert.ok((meta.match?.length ?? 0) + (meta.include?.length ?? 0) > 0, '@match/@include missing');
    assert.ok(meta.grant?.length > 0, '@grant missing (add "// @grant none" if nothing is used)');
    for (const g of meta.grant) assert.ok(VALID_GRANTS.has(g), 'unknown @grant ' + g);
    if (meta.grant.includes('none')) assert.equal(meta.grant.length, 1, '@grant none cannot be combined');
    for (const m of meta.match ?? []) {
      assert.match(m, /^(\*|https?|file|ftp):\/\/[^/]+\/.*$/, 'bad @match pattern: ' + m);
    }
  });

  test(file + ': unique @name', () => {
    const name = meta?.name?.[0];
    assert.ok(name);
    assert.ok(!names.has(name), 'duplicate @name, also used by ' + names.get(name));
    names.set(name, file);
  });

  test(file + ': syntax', () => {
    new vm.Script(code, { filename: file });
  });

  test(file + ': every used GM_* API is granted', () => {
    const body = stripMeta(code);
    const used = new Set(body.match(/\bGM_[A-Za-z]+\b/g) ?? []);
    const granted = new Set(meta?.grant ?? []);
    const missing = [...used].filter((g) => !granted.has(g));
    assert.deepEqual(missing, [], 'used but not granted: ' + missing.join(', '));
  });

  test(file + ': no embedded secrets', () => {
    const patterns = [
      /ghp_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /AIza[0-9A-Za-z_-]{30,}/,
      /sk-[A-Za-z0-9]{32,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];
    for (const re of patterns) assert.ok(!re.test(code), 'matches secret pattern ' + re);
  });
}

