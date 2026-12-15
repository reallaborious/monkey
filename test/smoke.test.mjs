// Loads every userscript into jsdom on a page matching its first @match,
// with only the GM_* APIs it grants, and fails on any thrown/async error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { listScripts, readScript, parseMeta, sampleUrl } from '../scripts/lib.mjs';

const SETTLE_MS = 400;

function makeGrants(window, grants) {
  const store = new Map();
  const all = {
    GM_getValue: (k, d) => (store.has(k) ? store.get(k) : d),
    GM_setValue: (k, v) => { store.set(k, v); },
    GM_deleteValue: (k) => { store.delete(k); },
    GM_listValues: () => [...store.keys()],
    GM_addValueChangeListener: () => 1,
    GM_removeValueChangeListener: () => {},
    GM_addStyle: (css) => {
      const s = window.document.createElement('style');
      s.textContent = css;
      (window.document.head || window.document.documentElement).appendChild(s);
      return s;
    },
    GM_setClipboard: () => {},
    GM_xmlhttpRequest: () => ({ abort() {} }),
    GM_openInTab: () => ({ close() {} }),
    GM_notification: () => {},
    GM_registerMenuCommand: () => 1,
    GM_unregisterMenuCommand: () => {},
    GM_download: () => ({ abort() {} }),
    GM_log: () => {},
    GM_info: { scriptHandler: 'Violentmonkey', script: {} },
    unsafeWindow: window,
  };
  const out = {};
  for (const g of grants) if (g in all) out[g] = all[g];
  return out;
}

for (const file of listScripts()) {
  const code = readScript(file);
  const meta = parseMeta(code);
  const pattern = meta?.match?.[0] ?? meta?.include?.[0] ?? 'https://example.com/';
  const url = sampleUrl(pattern);

  test(`${file}: loads and runs 400ms on ${url} without errors`, async () => {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e) => errors.push(e.detail ?? e));
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole,
    });
    const { window } = dom;
    window.addEventListener('error', (e) => errors.push(e.error ?? e.message));
    window.addEventListener('unhandledrejection', (e) => errors.push(e.reason));
    window.fetch = () => new Promise(() => {});
    window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.requestIdleCallback ??= (fn) => window.setTimeout(fn, 1);
    class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
    window.IntersectionObserver ??= NoopObserver;
    window.ResizeObserver ??= NoopObserver;
    window.scrollTo = () => {};
    window.prompt = () => '';
    window.alert = () => {};
    window.confirm = () => false;
    window.HTMLElement.prototype.scrollIntoView ??= () => {};
    Object.assign(window, makeGrants(window, meta?.grant ?? []));

    try {
      window.eval(code);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
    } catch (e) {
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=smoke ${file} (load)::${String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ')}`);
      throw e;
    } finally {
      window.close();
    }
    if (errors.length && process.env.GITHUB_ACTIONS) {
      const msg = errors.map((e) => String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ')).join(' || ');
      console.log(`::error title=smoke ${file}::${msg.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
    }
    assert.deepEqual(errors.map(String), [], `runtime errors in ${file}`);
  });
}
