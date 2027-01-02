// ==UserScript==
// @name         GitHub: Copy Gist 1.0.5
// @namespace    local.github-copy-gist
// @version      1.0.5
// @description  Adds Copy and Open buttons next to .user.js files: the Gist raw URL when the file is in the repository's Gist, otherwise the raw GitHub URL if it opens without signing in.
// @author       reallaborious
// @match        https://github.com/*
// @match        https://gist.github.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMyNDI5MmYiLz48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48Y2lyY2xlIGN4PSIyMCIgY3k9IjE4IiByPSI1Ii8+PGNpcmNsZSBjeD0iMjAiIGN5PSI0NiIgcj0iNSIvPjxjaXJjbGUgY3g9IjQ0IiBjeT0iNDYiIHI9IjUiLz48cGF0aCBkPSJNMjAgMjN2MTgiLz48cGF0aCBkPSJNNDQgNDFWMjhhNiA2IDAgMCAwLTYtNkgzMCIvPjxwYXRoIGQ9Ik0zMyAxOGwtNCA0IDQgNCIvPjwvZz48cGF0aCBkPSJNNTAgN2wyIDUgNSAyLTUgMi0yIDUtMi01LTUtMiA1LTJ6IiBmaWxsPSIjYTM3MWY3Ii8+PC9zdmc+
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/reallaborious/monkey/main/github-copy-gist.user.js
// @downloadURL  https://raw.githubusercontent.com/reallaborious/monkey/main/github-copy-gist.user.js
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @grant        GM_xmlhttpRequest
// @connect      gist.githubusercontent.com
// @connect      raw.githubusercontent.com
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  // ---- settings ----
  const GIST_PAGE_RE = /^https:\/\/gist\.github\.com\/([\w-]+\/[\da-f]{20,})\/?$/i;
  const gistKey = (repo) => `gist:${repo.toLowerCase()}`;
  const PUBLISHED_RE = /\.user\.js$/i; // userscripts only: also the files looked up in the repository's Gist
  const DONE_LABEL = 'Copied!';
  const DONE_MS = 1500;
  const LOOKUP_TIMEOUT_MS = 10000;
  const POLL_MS = 1500;                // safety net: re-run without DOM changes
  const BTN_CLASS = 'gh-copy-gist-btn';
  const GROUP_CLASS = 'gh-copy-gist-group';

  const COPY_RE = /^copy (file ?name|file path|path)\b/i;
  const SKIP_SEL = '.markdown-body, [role="tree"], [role="menu"], .blob-code';

  // GitHub wraps file names in invisible direction marks (U+200E)
  const stripDirectionMarks = (s) => (s || '').replace(/[​-‏‪-‮⁦-⁩]/g, '');
  const clean = (s) => stripDirectionMarks(s).replace(/\s+/g, ' ').trim();
  const baseName = (path) => stripDirectionMarks(path).split('/').pop().trim();

  const gistRawUrl = (gist, file) => {
    const [owner, id] = gist.split('/');
    return `https://gist.githubusercontent.com/${owner}/${id}/raw/${encodeURIComponent(file)}`;
  };
  const rawGitHubUrl = (repo, refAndPath) => `https://raw.githubusercontent.com/${repo}/${refAndPath}`;

  const segs = (pathname) => pathname.split('/').filter(Boolean);
  const pageRepo = () => segs(location.pathname).slice(0, 2).join('/');

  function blobFileName(parts) {
    if (parts[2] !== 'blob' || parts.length < 5) return '';
    const segment = parts[parts.length - 1];
    // Split first so an encoded slash cannot turn part of a filename into a path.
    try {
      const name = decodeURIComponent(segment);
      return name.includes('/') ? '' : name;
    } catch {
      return segment;
    }
  }

  // ---- raw GitHub URL ----
  // Blob URLs: "<ref>/<path>" is reused unsplit, so branch names containing "/" need no guessing.
  function rawFromBlob(pathname) {
    const [, owner, repo, , ...rest] = pathname.split('/');
    const pinned = /^[0-9a-f]{40}$/i.test(rest[0]);
    return { url: rawGitHubUrl(`${owner}/${repo}`, rest.join('/')), badge: pinned ? 'raw @commit' : 'raw' };
  }

  // Pull request head, read from the page header: classic markup, then React markup.
  function pullHead() {
    if (segs(location.pathname)[2] !== 'pull') return null;
    let link = document.querySelector('.commit-ref.head-ref a[href*="/tree/"]');
    for (const box of link ? [] : document.querySelectorAll('[class*="branches__"]')) {
      const links = box.querySelectorAll('a[data-component="BranchName"]'); // base, head
      if (links.length === 2) { link = links[1]; break; }
    }
    if (!link) return null;
    const m = new URL(link.getAttribute('href'), location.href).pathname.match(/^\/([^/]+\/[^/]+)\/tree\/(.+)$/);
    return m ? { repo: m[1], branch: m[2] } : null;
  }

  // null when the page does not identify both the branch and the full path.
  function rawFromDiff(el, text, file) {
    const listed = el.closest('[data-path]')?.getAttribute('data-path');
    const path = stripDirectionMarks(listed || text).split('\u2192').pop().trim(); // renames: "old \u2192 new"
    const head = pullHead();
    if (!head || path.includes('\u2026') || baseName(path) !== file) return null;
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    return { url: rawGitHubUrl(head.repo, `refs/heads/${head.branch}/${encoded}`), badge: 'raw' };
  }

  // ---- URL lookup ----
  // One cookie-less HEAD request per URL and page. Only HTTP 404 means "missing"; every other failure is an error.
  // A raw GitHub URL of a private repository answers 404 without cookies, so it is never offered.
  const lookups = new Map();

  function lookup(url) {
    let entry = lookups.get(url);
    if (entry) return entry;
    entry = { state: 'checking', detail: '' };
    lookups.set(url, entry);
    const done = (state, detail = '') => {
      if (entry.state !== 'checking') return;
      Object.assign(entry, { state, detail });
      schedule();
    };
    try {
      GM_xmlhttpRequest({
        method: 'HEAD',
        url,
        anonymous: true, // no cookies
        timeout: LOOKUP_TIMEOUT_MS,
        onload: (r) => {
          if (r.finalUrl && new URL(r.finalUrl).origin !== new URL(url).origin) done('error', 'unexpected redirect');
          else if (r.status >= 200 && r.status < 300) done('found');
          else if (r.status === 404) done('missing');
          else done('error', `HTTP ${r.status}`);
        },
        onerror: () => done('error', 'network error'),
        ontimeout: () => done('error', 'timed out'),
        onabort: () => done('error', 'aborted'),
      });
    } catch (e) {
      done('error', 'request not started');
    }
    return entry;
  }

  // The result shown while a lookup is unfinished or has failed; null once it answered.
  function unanswered(url) {
    const { state, detail } = lookup(url);
    if (state === 'checking') return { status: 'checking', badge: 'checking\u2026', title: `Checking ${url}` };
    if (state !== 'error') return null;
    return { status: 'error', retry: url, badge: 'lookup failed', title: `Lookup of ${url} failed (${detail}). Click to retry.` };
  }

  // The single source of the URL used by both buttons.
  function destination({ fixed, repo, file, raw }) {
    if (fixed) return { status: 'ready', url: fixed, badge: 'Gist', title: fixed };
    const gist = GM_getValue(gistKey(repo), '');
    let why = 'No Gist configured for this repository';
    if (gist) {
      const url = gistRawUrl(gist, file);
      const pending = unanswered(url);
      if (pending) return pending;
      if (lookup(url).state === 'found') return { status: 'ready', url, badge: 'Gist', title: url };
      why = 'Not found in the configured Gist';
    }
    if (!raw) return { status: 'unavailable', badge: 'no raw URL', title: `${why}. This page does not identify a branch and path.` };
    const pending = unanswered(raw.url);
    if (pending) return pending;
    if (lookup(raw.url).state === 'found') return { status: 'ready', url: raw.url, badge: raw.badge, title: `${why}: ${raw.url}` };
    const closed = 'The raw GitHub URL does not open without signing in (private repository or missing file)';
    if (gist) return { status: 'unavailable', badge: 'not in Gist', title: `${why}. ${closed}.` };
    return { status: 'setup', badge: 'set Gist URL', title: `${closed}. Click to set the Gist of ${repo}.` };
  }

  function configureGist(repo) {
    if (!repo.includes('/')) {
      window.alert('Open a GitHub repository to configure its gist.');
      return;
    }
    const key = gistKey(repo);
    const current = GM_getValue(key, '');
    const input = window.prompt(`Gist page URL for ${repo} (leave blank to clear):`, current ? `https://gist.github.com/${current}` : '');
    if (input === null) return;
    const url = input.trim();
    if (url) {
      const gist = url.match(GIST_PAGE_RE)?.[1];
      if (!gist) {
        window.alert('Enter a gist page URL from https://gist.github.com/.');
        return;
      }
      GM_setValue(key, gist);
    } else {
      GM_deleteValue(key);
    }
    lookups.clear();
    render();
  }

  function labelOf(el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const by = clean(ids.map((id) => (document.getElementById(id) || {}).textContent || '').join(' '));
    return by || clean(el.getAttribute('aria-label') || el.getAttribute('title'));
  }

  // ---- where the buttons go ----
  // Each collector calls add(node, spec, mode): the buttons are placed right after `node`, or at its end (mode 'append').

  // 1. Next to GitHub's "copy file name / path" button (diff headers, file view).
  function fromCopyButtons(add, covered) {
    for (const copy of document.querySelectorAll('button, clipboard-copy')) {
      if (copy.classList.contains(BTN_CLASS) || copy.closest(SKIP_SEL) || !COPY_RE.test(labelOf(copy))) continue;
      const value = stripDirectionMarks(copy.getAttribute('value')).trim(); // classic markup: <clipboard-copy value="path">
      let name = baseName(value);
      let link = null;
      // React markup: the name is a sibling heading / link of the button
      for (let box = copy.parentElement, i = 0; box && i < 3; box = box.parentElement, i++) {
        link = box.querySelector('a[href*="#diff-"]');
        if (link || box.matches('[class*="file-path-section"], .file-info')) break;
      }
      const parts = segs(location.pathname);
      const viewed = blobFileName(parts);
      if (!name && link) name = baseName(link.textContent);
      if (!name) name = viewed;
      if (!PUBLISHED_RE.test(name)) continue;
      if (link) covered.add(link);
      let raw = null;
      if (parts[2] !== 'blob') raw = rawFromDiff(copy, value || link?.textContent || '', name);
      else if (viewed === name) raw = rawFromBlob(location.pathname);
      // keep GitHub's tooltip directly behind its button
      const next = copy.nextElementSibling;
      const tip = next && next.matches('[data-component="Tooltip"], tool-tip, [role="tooltip"]') ? next : copy;
      add(tip, { repo: pageRepo(), file: name, raw });
    }
  }

  // 2. File names that are links without a copy button (file lists, search results, review comments).
  function fromFileLinks(add, covered) {
    for (const a of document.querySelectorAll('a[href*="/blob/"], a[href*="#diff-"]')) {
      if (covered.has(a) || a.closest(SKIP_SEL)) continue;
      let target;
      try { target = new URL(a.getAttribute('href'), location.href); } catch (e) { continue; }
      if (target.origin !== 'https://github.com') continue;
      const text = baseName(a.textContent);
      const parts = segs(target.pathname);
      const isBlob = parts[2] === 'blob';
      const file = isBlob ? blobFileName(parts) : text;
      if (file.trim() !== text || !PUBLISHED_RE.test(file)) continue;
      const raw = isBlob ? rawFromBlob(target.pathname) : rawFromDiff(a, a.textContent, file);
      const spec = { repo: parts.slice(0, 2).join('/') || pageRepo(), file, raw };
      // file list: the cell around the name truncates its content, so the button goes to the end of the column
      const column = a.closest('.react-directory-filename-column');
      if (column) add(column, spec, 'append');
      else add(a, spec);
    }
  }

  // 3. gist.github.com: every file of the gist being viewed.
  function fromGistPage(add) {
    const [owner, id] = segs(location.pathname);
    if (!owner || !/^[0-9a-f]{20,}$/i.test(id || '')) return;
    for (const el of document.querySelectorAll('.gist-blob-name')) {
      const file = clean(el.textContent);
      if (file) add(el.closest('a') || el, { file, fixed: gistRawUrl(`${owner}/${id}`, file) });
    }
  }

  // ---- buttons ----
  const specs = new WeakMap(); // groups created by this instance -> what they point to

  function makeButton(label, action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = BTN_CLASS + ' btn btn-sm';
    b.dataset.action = action;
    b.textContent = label;
    b.style.cssText = 'padding:0 8px;font-size:12px;line-height:22px';
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation(); // rows and headers react to clicks
      render(); // the page may have changed since the last run
      const spec = b.isConnected && specs.get(b.parentElement);
      if (!spec) return;
      const dest = destination(spec);
      if (dest.status === 'setup') {
        configureGist(spec.repo);
      } else if (dest.status === 'error') {
        lookups.delete(dest.retry);
        render();
      } else if (dest.status !== 'ready') {
        return;
      } else if (action === 'open') {
        GM_openInTab(dest.url, false);
      } else {
        GM_setClipboard(dest.url, 'text/plain');
        b.textContent = DONE_LABEL;
        clearTimeout(b.resetTimer);
        b.resetTimer = setTimeout(() => { b.textContent = label; }, DONE_MS);
      }
    });
    return b;
  }

  function makeGroup() {
    const group = document.createElement('span');
    group.className = GROUP_CLASS;
    group.style.cssText =
      'display:inline-flex;flex:none;align-items:center;gap:4px;white-space:nowrap;margin-left:8px;position:relative;z-index:1';
    const badge = document.createElement('span');
    badge.className = 'gh-copy-gist-dest';
    badge.style.cssText = 'font-size:12px;font-weight:400;opacity:.75';
    group.append(makeButton('Copy', 'copy'), makeButton('Open', 'open'), badge);
    return group;
  }

  // Writes only when the destination changed, so "Copied!" survives re-renders.
  function paint(group, spec) {
    const dest = destination(spec);
    const state = JSON.stringify(dest);
    if (group.dataset.state === state) return;
    group.dataset.state = state;
    group.dataset.url = dest.url || '';
    const [copy, open, badge] = group.children;
    clearTimeout(copy.resetTimer);
    copy.textContent = 'Copy';
    for (const b of [copy, open]) {
      b.disabled = dest.status === 'checking' || dest.status === 'unavailable';
      b.title = dest.title;
    }
    open.hidden = !PUBLISHED_RE.test(spec.file); // gist pages also list other files
    badge.textContent = dest.badge;
    badge.title = dest.title;
  }

  // Idempotent: writes to the DOM only when something is missing or outdated.
  let renderedPath = location.pathname;
  function render() {
    if (location.pathname !== renderedPath) { // navigation: look everything up again
      renderedPath = location.pathname;
      lookups.clear();
    }
    const wanted = new Set();
    const add = (node, spec, mode) => {
      let group = mode === 'append' ? node.lastElementChild : node.nextElementSibling;
      if (!group?.classList.contains(GROUP_CLASS) || !specs.has(group)) {
        // a group without a spec is a dead copy restored from a page snapshot
        if (group?.classList.contains(GROUP_CLASS)) group.remove();
        group = makeGroup();
        if (mode === 'append') node.appendChild(group);
        else node.after(group);
      }
      specs.set(group, spec);
      paint(group, spec);
      wanted.add(group);
    };
    if (location.hostname === 'gist.github.com') {
      fromGistPage(add);
    } else {
      const covered = new Set();
      fromCopyButtons(add, covered);
      fromFileLinks(add, covered);
    }
    document.querySelectorAll('.' + GROUP_CLASS).forEach((g) => { if (!wanted.has(g)) g.remove(); });
  }

  // ---- driver ----
  if (location.hostname === 'github.com') {
    GM_registerMenuCommand('Set repository gist URL', () => configureGist(pageRepo()));
  }
  // Throttle, not debounce: some pages mutate constantly and would starve a debounced run.
  let timer = 0;
  const schedule = () => { if (!timer) timer = setTimeout(() => { timer = 0; render(); }, 250); };

  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  for (const ev of ['turbo:load', 'turbo:render', 'pjax:end']) document.addEventListener(ev, schedule);
  window.addEventListener('popstate', schedule);
  setInterval(schedule, POLL_MS);
  render();
})();
