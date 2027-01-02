// ==UserScript==
// @name         GitHub: Copy Gist 1.0.3
// @namespace    local.github-copy-gist
// @version      1.0.3
// @description  Adds a "Copy gist" button next to file names (diffs, file view, file lists, gist pages). One click copies the raw gist link of that script.
// @author       reallaborious
// @match        https://github.com/*
// @match        https://gist.github.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMyNDI5MmYiLz48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48Y2lyY2xlIGN4PSIyMCIgY3k9IjE4IiByPSI1Ii8+PGNpcmNsZSBjeD0iMjAiIGN5PSI0NiIgcj0iNSIvPjxjaXJjbGUgY3g9IjQ0IiBjeT0iNDYiIHI9IjUiLz48cGF0aCBkPSJNMjAgMjN2MTgiLz48cGF0aCBkPSJNNDQgNDFWMjhhNiA2IDAgMCAwLTYtNkgzMCIvPjxwYXRoIGQ9Ik0zMyAxOGwtNCA0IDQgNCIvPjwvZz48cGF0aCBkPSJNNTAgN2wyIDUgNSAyLTUgMi0yIDUtMi01LTUtMiA1LTJ6IiBmaWxsPSIjYTM3MWY3Ii8+PC9zdmc+
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/reallaborious/monkey/main/github-copy-gist.user.js
// @downloadURL  https://raw.githubusercontent.com/reallaborious/monkey/main/github-copy-gist.user.js
// @grant        GM_setClipboard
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
  const PUBLISHED_RE = /\.user\.js$/i; // only these files are pushed to the gist
  const LABEL = 'Copy gist';
  const DONE_LABEL = 'Copied!';
  const DONE_MS = 1500;
  const POLL_MS = 1500;                // safety net: re-run without DOM changes
  const BTN_CLASS = 'gh-copy-gist-btn';

  const COPY_RE = /^copy (file ?name|file path|path)\b/i;
  const SKIP_SEL = '.markdown-body, [role="tree"], [role="menu"], .blob-code';

  // GitHub wraps file names in invisible direction marks (U+200E)
  const stripDirectionMarks = (s) => (s || '').replace(/[​-‏‪-‮⁦-⁩]/g, '');
  const clean = (s) => stripDirectionMarks(s).replace(/\s+/g, ' ').trim();
  const baseName = (path) => stripDirectionMarks(path).split('/').pop().trim();

  const rawUrl = (gist, file) => {
    const [owner, id] = gist.split('/');
    return `https://gist.githubusercontent.com/${owner}/${id}/raw/${encodeURIComponent(file)}`;
  };

  function linkFor(repo, file) {
    if (!repo || !PUBLISHED_RE.test(file)) return null;
    const gist = GM_getValue(gistKey(repo), '');
    return gist ? rawUrl(gist, file) : null;
  }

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

  function configureGist() {
    const repo = pageRepo();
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
    render();
  }

  function labelOf(el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const by = clean(ids.map((id) => (document.getElementById(id) || {}).textContent || '').join(' '));
    return by || clean(el.getAttribute('aria-label') || el.getAttribute('title'));
  }

  // ---- where the buttons go ----
  // Each collector calls add(node, url, mode): the button is placed right after `node`, or at its end (mode 'append').

  // 1. Next to GitHub's "copy file name / path" button (diff headers, file view).
  function fromCopyButtons(add, covered) {
    for (const copy of document.querySelectorAll('button, clipboard-copy')) {
      if (copy.classList.contains(BTN_CLASS) || copy.closest(SKIP_SEL) || !COPY_RE.test(labelOf(copy))) continue;
      let name = baseName(copy.getAttribute('value')); // classic markup: <clipboard-copy value="path">
      let link = null;
      // React markup: the name is a sibling heading / link of the button
      for (let box = copy.parentElement, i = 0; box && i < 3; box = box.parentElement, i++) {
        link = box.querySelector('a[href*="#diff-"]');
        if (link || box.matches('[class*="file-path-section"], .file-info')) break;
      }
      if (!name && link) name = baseName(link.textContent);
      if (!name) name = blobFileName(segs(location.pathname));
      const url = name && linkFor(pageRepo(), name);
      if (!url) continue;
      if (link) covered.add(link);
      // keep GitHub's tooltip directly behind its button
      const next = copy.nextElementSibling;
      const tip = next && next.matches('[data-component="Tooltip"], tool-tip, [role="tooltip"]') ? next : copy;
      add(tip, url);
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
      const file = parts[2] === 'blob' ? blobFileName(parts) : text;
      if (file.trim() !== text) continue;
      const url = linkFor(parts.slice(0, 2).join('/') || pageRepo(), file);
      if (!url) continue;
      // file list: the cell around the name truncates its content, so the button goes to the end of the column
      const column = a.closest('.react-directory-filename-column');
      if (column) add(column, url, 'append');
      else add(a, url);
    }
  }

  // 3. gist.github.com: every file of the gist being viewed.
  function fromGistPage(add) {
    const [owner, id] = segs(location.pathname);
    if (!owner || !/^[0-9a-f]{20,}$/i.test(id || '')) return;
    for (const el of document.querySelectorAll('.gist-blob-name')) {
      const file = clean(el.textContent);
      if (file) add(el.closest('a') || el, rawUrl(`${owner}/${id}`, file));
    }
  }

  // ---- button ----
  function makeButton() {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = BTN_CLASS + ' btn btn-sm';
    b.textContent = LABEL;
    b.style.cssText =
      'flex:none;white-space:nowrap;margin-left:8px;padding:0 8px;font-size:12px;line-height:22px;position:relative;z-index:1';
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation(); // rows and headers react to clicks
      GM_setClipboard(b.dataset.url, 'text/plain');
      b.textContent = DONE_LABEL;
      clearTimeout(b.resetTimer);
      b.resetTimer = setTimeout(() => { b.textContent = LABEL; }, DONE_MS);
    });
    return b;
  }

  // Idempotent: writes to the DOM only when something is missing or outdated.
  function render() {
    const wanted = new Set();
    const add = (node, url, mode) => {
      let b = mode === 'append' ? node.lastElementChild : node.nextElementSibling;
      if (!b || !b.classList.contains(BTN_CLASS)) {
        b = makeButton();
        if (mode === 'append') node.appendChild(b);
        else node.after(b);
      }
      if (b.dataset.url !== url) { // React reuses headers for other files
        b.dataset.url = url;
        b.title = url;
        b.textContent = LABEL;
      }
      wanted.add(b);
    };
    if (location.hostname === 'gist.github.com') {
      fromGistPage(add);
    } else {
      const covered = new Set();
      fromCopyButtons(add, covered);
      fromFileLinks(add, covered);
    }
    document.querySelectorAll('.' + BTN_CLASS).forEach((b) => { if (!wanted.has(b)) b.remove(); });
  }

  // ---- driver ----
  if (location.hostname === 'github.com') {
    GM_registerMenuCommand('Set repository gist URL', configureGist);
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
