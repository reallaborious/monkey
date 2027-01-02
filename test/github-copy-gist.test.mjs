import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const REPO = 'example-owner/example-repo';
const GIST = 'example-owner/0123456789abcdef0123';
const GIST_PAGE = `https://gist.github.com/${GIST}`;
const FILE = 'example.user.js';
const code = readScript('github-copy-gist.user.js');
const gistRawUrl = (file) => `https://gist.githubusercontent.com/${GIST}/raw/${encodeURIComponent(file)}`;

function run(path, body, { origin = 'https://github.com', settings = new Map([[`gist:${REPO}`, GIST]]) } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url: origin + path, runScripts: 'outside-only' });
  const copied = [];
  const menu = new Map();
  const alerts = [];
  dom.window.GM_setClipboard = (value, type) => copied.push({ value, type });
  dom.window.GM_getValue = (key, fallback) => settings.get(key) ?? fallback;
  dom.window.GM_setValue = (key, value) => settings.set(key, value);
  dom.window.GM_deleteValue = (key) => settings.delete(key);
  dom.window.GM_registerMenuCommand = (label, callback) => menu.set(label, callback);
  dom.window.alert = (message) => alerts.push(message);
  dom.window.eval(code);
  const buttons = () => [...dom.window.document.querySelectorAll('.gh-copy-gist-btn')];
  function configure(value) {
    let previous;
    dom.window.prompt = (_message, current) => { previous = current; return value; };
    menu.get('Set repository gist URL')();
    return previous;
  }
  return { dom, copied, buttons, configure, alerts };
}

const header = (file) => `
  <div class="file-path-section__x">
    <h3><a href="#diff-abc"><code>‎${file}‎</code></a></h3>
    <button type="button" aria-labelledby="tip"></button>
    <span data-component="Tooltip" id="tip">Copy file name to clipboard</span>
  </div>`;

test('diff header: one button after the copy button, copies the gist link', () => {
  const { dom, copied, buttons } = run(`/${REPO}/pull/1/files`, header(FILE));
  try {
    assert.equal(buttons().length, 1);
    assert.equal(buttons()[0].previousElementSibling.id, 'tip');
    buttons()[0].click();
    assert.deepEqual(copied, [{ value: gistRawUrl(FILE), type: 'text/plain' }]);
  } finally { dom.window.close(); }
});

test('file view uses the URL for the file name', () => {
  const file = ' file  name.user.js';
  const path = `/${REPO}/blob/main/a%20folder/${encodeURIComponent(file)}`;
  const { dom, buttons } = run(path, '<div><button aria-label="Copy path"></button></div>');
  try { assert.deepEqual(buttons().map((b) => b.dataset.url), [gistRawUrl(file)]); } finally { dom.window.close(); }
});

test('file list: button for published scripts only', () => {
  const row = (f) => `<div class="react-directory-filename-column"><div><a href="/${REPO}/blob/main/${f}">${f}</a></div></div>`;
  const { dom, buttons } = run(`/${REPO}`, row(FILE) + row('package.json'));
  try { assert.deepEqual(buttons().map((b) => b.dataset.url), [gistRawUrl(FILE)]); } finally { dom.window.close(); }
});

test('nested blob links preserve spaces and decode the filename once', () => {
  const files = [' two  spaces.user.js', 'literal%20text.user.js', '100% ready.user.js'];
  const rows = files.map((file) => `<div class="react-directory-filename-column">
    <a href="/${REPO}/blob/main/a%20folder/nested/${encodeURIComponent(file)}">${file}</a>
  </div>`).join('');
  const { dom, copied, buttons } = run(`/${REPO}`, rows);
  try {
    assert.equal(buttons().length, files.length);
    for (const button of buttons()) button.click();
    assert.deepEqual(copied, files.map((file) => ({ value: gistRawUrl(file), type: 'text/plain' })));
  } finally { dom.window.close(); }
});

test('blob links verify the filename even with a malformed percent escape', () => {
  const path = `/${REPO}/blob/main`;
  const literal = 'literal%ZZ.user.js';
  const links = `
    <a href="${path}/broken%ZZ.user.js">other.user.js</a>
    <a href="${path}/folder%2F${FILE}">${FILE}</a>
    <a href="${path}/different%20name.user.js">display name.user.js</a>
    <a href="${path}/${literal}">${literal}</a>
    <a href="${path}/${FILE}">${FILE}</a>`;
  const { dom, buttons } = run(`/${REPO}`, links);
  try {
    assert.deepEqual(buttons().map((button) => button.dataset.url), [gistRawUrl(literal), gistRawUrl(FILE)]);
  } finally { dom.window.close(); }
});

test('diff link without a copy button supports spaced filenames', () => {
  const file = 'review this.user.js';
  const { dom, buttons } = run(`/${REPO}/pull/1/files`, `<a href="#diff-abc">folder/${file}</a>`);
  try { assert.deepEqual(buttons().map((button) => button.dataset.url), [gistRawUrl(file)]); }
  finally { dom.window.close(); }
});

test('other repositories get no button', () => {
  const { dom, buttons } = run('/someone/else/pull/1/files', header(FILE));
  try { assert.equal(buttons().length, 0); } finally { dom.window.close(); }
});

test('menu configures and clears the current repository without affecting other repositories', () => {
  const settings = new Map([['gist:another-owner/another-repo', GIST]]);
  const { dom, buttons, copied, configure, alerts } = run(`/${REPO.toUpperCase()}/pull/1/files`, header(FILE), { settings });
  try {
    assert.equal(buttons().length, 0);
    assert.equal(configure(`${GIST_PAGE}/`), '');
    assert.equal(buttons().length, 1);
    buttons()[0].click();
    assert.deepEqual(copied, [{ value: gistRawUrl(FILE), type: 'text/plain' }]);
    assert.equal(configure(null), GIST_PAGE);
    assert.equal(configure('https://example.com/not-a-gist'), GIST_PAGE);
    assert.equal(alerts.length, 1);
    assert.equal(buttons().length, 1);
    configure('  ');
    assert.equal(buttons().length, 0);
    assert.deepEqual(settings, new Map([['gist:another-owner/another-repo', GIST]]));
  } finally { dom.window.close(); }
});

test('gist page: copies an encoded raw link without repository configuration', () => {
  const file = 'an example.py';
  const body = `<a href="#f"><strong class="gist-blob-name">${file}</strong></a>`;
  const { dom, buttons, copied } = run(`/${GIST}`, body, { origin: 'https://gist.github.com', settings: new Map() });
  try {
    assert.equal(buttons().length, 1);
    buttons()[0].click();
    assert.deepEqual(copied, [{ value: gistRawUrl(file), type: 'text/plain' }]);
  } finally { dom.window.close(); }
});
