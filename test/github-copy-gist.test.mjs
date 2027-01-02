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

const rawUrl = (path, repo = REPO) => `https://raw.githubusercontent.com/${repo}/${path}`;

// reply: HTTP status | 'onerror' | 'ontimeout' | 'onabort' | 'throw' | 'hold' | a response object
function run(path, body, { origin = 'https://github.com', settings = new Map([[`gist:${REPO}`, GIST]]), reply = () => 200 } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url: origin + path, runScripts: 'outside-only' });
  const copied = [];
  const opened = [];
  const requests = [];
  const menu = new Map();
  const alerts = [];
  const w = dom.window;
  w.GM_setClipboard = (value, type) => copied.push({ value, type });
  w.GM_openInTab = (url, background) => opened.push({ url, background });
  w.GM_xmlhttpRequest = (details) => {
    requests.push(details);
    const r = reply(details.url, requests.length);
    if (r === 'throw') throw new Error('blocked');
    if (r === 'hold') return;
    if (typeof r === 'string') details[r]();
    else details.onload(typeof r === 'number' ? { status: r, finalUrl: details.url } : r);
  };
  w.GM_getValue = (key, fallback) => settings.get(key) ?? fallback;
  w.GM_setValue = (key, value) => settings.set(key, value);
  w.GM_deleteValue = (key) => settings.delete(key);
  w.GM_registerMenuCommand = (label, callback) => menu.set(label, callback);
  w.alert = (message) => alerts.push(message);
  w.eval(code);
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  const groups = () => all('.gh-copy-gist-group');
  const buttons = () => all('.gh-copy-gist-btn[data-action="copy"]');
  const urls = () => groups().map((g) => g.dataset.url);
  const badges = () => all('.gh-copy-gist-dest').map((e) => e.textContent);
  const settle = () => new Promise((resolve) => w.setTimeout(resolve, 320));
  function configure(value) {
    let previous;
    w.prompt = (_message, current) => { previous = current; return value; };
    menu.get('Set repository gist URL')();
    return previous;
  }
  // Clicks Copy and Open of every group and returns what each produced.
  function use() {
    copied.length = opened.length = 0;
    for (const button of all('.gh-copy-gist-btn')) if (!button.hidden) button.click();
    return { copy: copied.map((c) => c.value), open: opened.map((o) => o.url) };
  }
  return { dom, w, copied, opened, requests, groups, buttons, urls, badges, settle, configure, alerts, use };
}

const both = (...urls) => ({ copy: urls, open: urls });
const row = (href, text) => `<div class="react-directory-filename-column"><a href="${href}">${text}</a></div>`;
const blobRow = (ref, path) => row(`/${REPO}/blob/${ref}/${path.split('/').map(encodeURIComponent).join('/')}`, path.split('/').pop());

// The Gist has no such file; the raw GitHub URL is public.
const notInGist = (url) => (url.startsWith('https://gist.') ? 404 : 200);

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
    assert.equal(buttons()[0].parentElement.previousElementSibling.id, 'tip');
    buttons()[0].click();
    assert.deepEqual(copied, [{ value: gistRawUrl(FILE), type: 'text/plain' }]);
  } finally { dom.window.close(); }
});

test('file view uses the URL for the file name', () => {
  const file = ' file  name.user.js';
  const path = `/${REPO}/blob/main/a%20folder/${encodeURIComponent(file)}`;
  const { dom, urls } = run(path, '<div><button aria-label="Copy path"></button></div>');
  try { assert.deepEqual(urls(), [gistRawUrl(file)]); } finally { dom.window.close(); }
});

test('file list: button for published scripts only', () => {
  const row = (f) => `<div class="react-directory-filename-column"><div><a href="/${REPO}/blob/main/${f}">${f}</a></div></div>`;
  const { dom, urls } = run(`/${REPO}`, row(FILE) + row('package.json'));
  try { assert.deepEqual(urls(), [gistRawUrl(FILE)]); } finally { dom.window.close(); }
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
  const { dom, urls } = run(`/${REPO}`, links);
  try {
    assert.deepEqual(urls(), [gistRawUrl(literal), gistRawUrl(FILE)]);
  } finally { dom.window.close(); }
});

test('diff link without a copy button supports spaced filenames', () => {
  const file = 'review this.user.js';
  const { dom, urls } = run(`/${REPO}/pull/1/files`, `<a href="#diff-abc">folder/${file}</a>`);
  try { assert.deepEqual(urls(), [gistRawUrl(file)]); }
  finally { dom.window.close(); }
});

test('a public repository without a configured Gist gets raw buttons and never asks the Gist host', () => {
  const { dom, use, badges, requests } = run('/someone/else', row('/someone/else/blob/main/a.user.js', 'a.user.js'));
  try {
    assert.deepEqual(badges(), ['raw']);
    assert.deepEqual(use(), both(rawUrl('main/a.user.js', 'someone/else')));
    assert.deepEqual(requests.map((r) => r.url), [rawUrl('main/a.user.js', 'someone/else')]);
  } finally { dom.window.close(); }
});

test('private repository without a Gist: no raw URL, a click asks for the Gist and then uses it', () => {
  const settings = new Map();
  const t = run(`/${REPO}`, blobRow('main', FILE), { settings, reply: (url) => (url.startsWith('https://gist.') ? 200 : 404) });
  try {
    assert.deepEqual(t.badges(), ['set Gist URL']);
    assert.deepEqual(t.urls(), ['']);
    let asked = 0;
    t.w.prompt = () => { asked++; return GIST_PAGE; };
    t.w.document.querySelector('[data-action="open"]').click();
    assert.equal(asked, 1);
    assert.deepEqual([t.copied.length, t.opened.length], [0, 0]);
    assert.deepEqual(settings, new Map([[`gist:${REPO}`, GIST]]));
    assert.deepEqual(t.badges(), ['Gist']);
    assert.deepEqual(t.use(), both(gistRawUrl(FILE)));
  } finally { t.dom.window.close(); }
});

test('private repository with a Gist: the Gist URL, without asking for the raw URL', () => {
  const t = run(`/${REPO}`, blobRow('main', FILE), { reply: (url) => (url.startsWith('https://gist.') ? 200 : 404) });
  try {
    assert.deepEqual(t.use(), both(gistRawUrl(FILE)));
    assert.deepEqual(t.requests.map((r) => r.url), [gistRawUrl(FILE)]);
  } finally { t.dom.window.close(); }
});

test('private repository, file not in the Gist: no URL', () => {
  const t = run(`/${REPO}`, blobRow('main', FILE), { reply: () => 404 });
  try {
    assert.deepEqual(t.badges(), ['not in Gist']);
    assert.deepEqual(t.use(), both());
  } finally { t.dom.window.close(); }
});

test('a failed raw lookup gives no URL and can be retried', () => {
  let fail = true;
  const t = run(`/${REPO}`, blobRow('main', FILE), { settings: new Map(), reply: () => (fail ? 500 : 200) });
  try {
    assert.deepEqual(t.badges(), ['lookup failed']);
    fail = false;
    t.w.document.querySelector('[data-action="copy"]').click();
    assert.deepEqual(t.use(), both(rawUrl(`main/${FILE}`)));
  } finally { t.dom.window.close(); }
});

test('menu configures and clears the current repository without affecting other repositories', () => {
  const settings = new Map([['gist:another-owner/another-repo', GIST]]);
  const { dom, buttons, badges, copied, configure, alerts } = run(`/${REPO.toUpperCase()}`, blobRow('main', FILE), { settings });
  try {
    assert.deepEqual(badges(), ['raw']);
    assert.equal(configure(`${GIST_PAGE}/`), '');
    assert.equal(buttons().length, 1);
    buttons()[0].click();
    assert.deepEqual(copied, [{ value: gistRawUrl(FILE), type: 'text/plain' }]);
    assert.equal(configure(null), GIST_PAGE);
    assert.equal(configure('https://example.com/not-a-gist'), GIST_PAGE);
    assert.equal(alerts.length, 1);
    assert.equal(buttons().length, 1);
    configure('  ');
    assert.deepEqual(badges(), ['raw']);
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

test('gist page: .user.js gets Copy and Open with the same URL, other files only Copy', () => {
  const body = ['a.user.js', 'notes.md'].map((f) => `<a href="#f"><strong class="gist-blob-name">${f}</strong></a>`).join('');
  const { dom, use, badges, requests } = run(`/${GIST}`, body, { origin: 'https://gist.github.com' });
  try {
    assert.deepEqual(badges(), ['Gist', 'Gist']);
    assert.deepEqual(use(), { copy: [gistRawUrl('a.user.js'), gistRawUrl('notes.md')], open: [gistRawUrl('a.user.js')] });
    assert.equal(requests.length, 0);
  } finally { dom.window.close(); }
});

const NESTED = [
  ['main', FILE],
  ['main', 'a folder/deeper/spaced name.user.js'],
  ['feature/slash/branch', 'dir/100% #1.user.js'],
];
for (const [status, label] of [[200, 'Gist'], [404, 'raw']]) {
  test(`both buttons, nested paths and slash branches: ${label}`, () => {
    const { dom, use, badges, requests, opened } = run(`/${REPO}`, NESTED.map(([ref, path]) => blobRow(ref, path)).join(''), { reply: (url) => (status === 404 ? notInGist(url) : status) });
    try {
      const expected = NESTED.map(([ref, path]) => (status === 200
        ? gistRawUrl(path.split('/').pop())
        : rawUrl(`${ref}/${path.split('/').map(encodeURIComponent).join('/')}`)));
      assert.deepEqual(badges(), NESTED.map(() => label));
      assert.deepEqual(use(), both(...expected));
      assert.ok(opened.every((o) => o.background === false));
      assert.ok(requests.every((r) => r.method === 'HEAD' && r.anonymous && r.timeout > 0));
    } finally { dom.window.close(); }
  });

  test(`blob page: both buttons use the viewed ref and path: ${label}`, () => {
    const { dom, use } = run(`/${REPO}/blob/feature/x/a%20dir/${FILE}`, '<div><button aria-label="Copy path"></button></div>', { reply: (url) => (status === 404 ? notInGist(url) : status) });
    try { assert.deepEqual(use(), both(status === 200 ? gistRawUrl(FILE) : rawUrl(`feature/x/a%20dir/${FILE}`))); }
    finally { dom.window.close(); }
  });
}

test('a permalink is labelled as pinned to a commit', () => {
  const sha = 'a'.repeat(40);
  const { dom, badges, urls } = run(`/${REPO}`, blobRow(sha, FILE), { reply: notInGist });
  try {
    assert.deepEqual(badges(), ['raw @commit']);
    assert.deepEqual(urls(), [rawUrl(`${sha}/${FILE}`)]);
  } finally { dom.window.close(); }
});

const classicHead = (repo, branch) => `<span class="commit-ref head-ref"><a href="/${repo}/tree/${branch}">${branch}</a></span>`;
const reactHead = (repo, branch) => `<div class="branches__x"><a data-component="BranchName" href="/${REPO}/tree/main">main</a>
  <span>from </span><div><a data-component="BranchName" href="/${repo}/tree/${branch}">${branch}</a></div></div>`;
const diff = (path) => `<div class="file-header" data-path="${path}"><div class="file-info">
  <a href="#diff-abc" title="${path}">${path}</a><clipboard-copy aria-label="Copy file name to clipboard" value="${path}"></clipboard-copy></div></div>`;

for (const [markup, head] of [['classic', classicHead], ['React', reactHead]]) {
  for (const [status, label] of [[200, 'Gist'], [404, 'raw']]) {
    test(`pull request diff (${markup}), fork head and nested path: ${label}`, () => {
      const path = 'src/a dir/x.user.js';
      const raw = rawUrl('refs/heads/feature/y/src/a%20dir/x.user.js', 'fork-owner/example-repo');
      const { dom, use } = run(`/${REPO}/pull/1/files`, head('fork-owner/example-repo', 'feature/y') + diff(path), { reply: (url) => (status === 404 ? notInGist(url) : status) });
      try { assert.deepEqual(use(), both(status === 200 ? gistRawUrl('x.user.js') : raw)); } finally { dom.window.close(); }
    });
  }
}

test('renamed file in a diff link uses the new path', () => {
  const { dom, urls } = run(`/${REPO}/pull/1/files`,
    `${classicHead(REPO, 'topic')}<a href="#diff-a">old/a.user.js → new/b.user.js</a>`, { reply: notInGist });
  try { assert.deepEqual(urls(), [rawUrl('refs/heads/topic/new/b.user.js')]); } finally { dom.window.close(); }
});

for (const [name, path] of [['commit page', '/commit/abc1234'], ['compare page', '/compare/a...b'], ['pull request without a head link', '/pull/1/files']]) {
  test(`${name}: no guessed raw URL; a Gist file still works`, () => {
    const missing = run(`/${REPO}${path}`, diff(FILE), { reply: () => 404 });
    const found = run(`/${REPO}${path}`, diff(FILE));
    try {
      assert.deepEqual(missing.badges(), ['no raw URL']);
      assert.ok([...missing.w.document.querySelectorAll('.gh-copy-gist-btn')].every((b) => b.disabled));
      assert.deepEqual(missing.use(), both());
      assert.deepEqual(found.use(), both(gistRawUrl(FILE)));
    } finally { missing.dom.window.close(); found.dom.window.close(); }
  });
}

const FAILURES = [401, 403, 429, 500, 503, 'onerror', 'ontimeout', 'onabort', 'throw',
  { status: 200, finalUrl: 'https://github.com/login' }];
for (const failure of FAILURES) {
  test(`lookup failure ${JSON.stringify(failure)}: no fallback, both buttons retry`, () => {
    for (const action of ['copy', 'open']) {
      for (const [status, expected] of [[200, gistRawUrl(FILE)], [404, rawUrl(`main/${FILE}`)]]) {
        const t = run(`/${REPO}`, blobRow('main', FILE), { reply: (url, n) => (n === 1 ? failure : status === 404 ? notInGist(url) : status) });
        try {
          assert.deepEqual(t.badges(), ['lookup failed']);
          assert.deepEqual(t.urls(), ['']);
          t.w.document.querySelector(`[data-action="${action}"]`).click();
          assert.deepEqual([t.copied.length, t.opened.length], [0, 0]);
          assert.equal(t.requests.length, status === 404 ? 3 : 2);
          assert.deepEqual(t.use(), both(expected));
        } finally { t.dom.window.close(); }
      }
    }
  });
}

test('buttons are disabled while checking and update when the answer arrives', async () => {
  const t = run(`/${REPO}`, blobRow('main', FILE), { reply: () => 'hold' });
  try {
    assert.deepEqual(t.badges(), ['checking…']);
    assert.deepEqual(t.use(), both());
    t.requests[0].onload({ status: 404 });
    await t.settle();
    assert.deepEqual(t.badges(), ['checking…']); // now checking the raw URL
    t.requests[1].onload({ status: 200 });
    await t.settle();
    assert.deepEqual(t.use(), both(rawUrl(`main/${FILE}`)));
    assert.equal(t.requests.length, 2);
  } finally { t.dom.window.close(); }
});

test('one request per URL and no DOM writes once settled', async () => {
  const t = run(`/${REPO}`, blobRow('main', FILE) + blobRow('main', FILE));
  try {
    await t.settle();
    let writes = 0;
    const observer = new t.w.MutationObserver((records) => { writes += records.length; });
    observer.observe(t.w.document.body, { childList: true, subtree: true, attributes: true });
    t.w.document.dispatchEvent(new t.w.Event('turbo:load'));
    await t.settle();
    assert.equal(writes, 0);
    assert.equal(t.requests.length, 1);
    assert.equal(t.groups().length, 2);
    observer.disconnect();
  } finally { t.dom.window.close(); }
});

test('repeated navigation: fresh lookups, no duplicates, no stale URL', async () => {
  let status = 200;
  const t = run(`/${REPO}/tree/main`, blobRow('main', FILE), { reply: (url) => (status === 404 ? notInGist(url) : status) });
  const go = async (path, html) => {
    t.w.history.pushState({}, '', path);
    t.w.document.body.innerHTML = html;
    t.w.document.dispatchEvent(new t.w.Event('turbo:load'));
    await t.settle();
  };
  try {
    for (let i = 0; i < 3; i++) {
      status = 404;
      await go(`/${REPO}/tree/dev/sub`, blobRow('dev', 'sub/other.user.js'));
      assert.equal(t.groups().length, 1);
      assert.deepEqual(t.use(), both(rawUrl('dev/sub/other.user.js')));
      status = 200;
      await go(`/${REPO}/tree/main`, blobRow('main', FILE));
      assert.equal(t.groups().length, 1);
      assert.deepEqual(t.use(), both(gistRawUrl(FILE)));
    }
    assert.equal(t.requests.length, 10);
  } finally { t.dom.window.close(); }
});

test('a page snapshot restored with dead buttons gets working ones', async () => {
  const t = run(`/${REPO}`, blobRow('main', FILE) + `<a href="/${REPO}/blob/main/${FILE}">${FILE}</a>`);
  try {
    await t.settle();
    const snapshot = t.w.document.body.innerHTML;
    t.w.document.body.innerHTML = snapshot; // clones carry no event listeners
    await t.settle();
    assert.equal(t.groups().length, 2);
    assert.deepEqual(t.use(), both(gistRawUrl(FILE), gistRawUrl(FILE)));
  } finally { t.dom.window.close(); }
});

for (const action of ['copy', 'open']) {
  test(`a row reused for another file: an immediate ${action} click uses the new file`, () => {
    const t = run(`/${REPO}`, blobRow('main', 'first.user.js'));
    try {
      const link = t.w.document.querySelector('a');
      link.href = `/${REPO}/blob/main/second.user.js`;
      link.textContent = 'second.user.js';
      t.w.document.querySelector(`[data-action="${action}"]`).click(); // before the throttled re-render
      const got = action === 'copy' ? t.copied[0].value : t.opened[0].url;
      assert.equal(got, gistRawUrl('second.user.js'));
    } finally { t.dom.window.close(); }
  });
}

test('a late answer for the previous page does not change the current one', async () => {
  const t = run(`/${REPO}/tree/main`, blobRow('main', 'old.user.js'), { reply: () => 'hold' });
  try {
    t.w.history.pushState({}, '', `/${REPO}/tree/dev`);
    t.w.document.body.innerHTML = blobRow('dev', 'new.user.js');
    await t.settle();
    t.requests[0].onload({ status: 200 });
    await t.settle();
    assert.deepEqual(t.badges(), ['checking…']);
    t.requests[1].onload({ status: 404 });
    await t.settle();
    t.requests[2].onload({ status: 200 });
    await t.settle();
    assert.deepEqual(t.use(), both(rawUrl('dev/new.user.js')));
  } finally { t.dom.window.close(); }
});
