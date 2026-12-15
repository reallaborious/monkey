// ==UserScript==
// @name         Claude: Telegram Share 1.3.1
// @namespace    local.claude.tgshare
// @version      1.3.1
// @description  Adds a "Telegram" button to file panels and file cards on claude.ai (any file type): add a comment, edit text files, then pick the chat in Telegram's own share dialog (desktop app, or Telegram Web as backup). Sends as text or as the file itself.
// @author       reallaborious
// @match        https://claude.ai/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNkOTc3NTciLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjM0IiByPSIxNyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjQiLz48cGF0aCBkPSJNMzIgMjR2MTBsNyA1IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTI3IDEyaDEwIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+
// @run-at       document-start
// @grant        none
// ==/UserScript==

// Runs in the page world (@grant none) so it can see the clipboard write and the download made by the panel's own buttons.
// Flow: "Telegram" button in the header of a file panel or file card -> the file is taken by pressing its own Download
// button (the download is intercepted, nothing is saved) or its Copy button (the write is intercepted, the real
// clipboard is left alone). Markdown tries Copy first and, if both fail, converts the rendered panel to Markdown.
// -> dialog with comment + editable text (text files) or file name and size (binary files) -> Telegram share link.
//   App: tg://msg_url?url=<message> (Telegram Desktop shows its chat picker; "url" must not be empty, otherwise the
//   app only opens and the t.me page is a dead end, so the whole message travels in "url")
//   Web: https://web.telegram.org/k/#?tgaddr=<that tg:// link>. Telegram Web may ignore the share link and just open,
//   so the message is also put on the clipboard on every send: paste it with Ctrl+V into the chat.
// A share link carries text only. Files (and text longer than one Telegram message) go through the Web Share API where
// the browser accepts them, otherwise the file is downloaded and the share dialog opens with the file name as the
// message to attach it to.
(function () {
  'use strict';

  const DEBUG = false; // logs to DevTools console; set true when the button does not show up
  const log = (...a) => DEBUG && console.log('[tg-share]', ...a);

  // ---------- tunables (adjust here if claude.ai changes its markup) ----------
  const COPY_LABEL = /^(copy|copy to clipboard|copy text|kopiraj|копировать|копіювати|copiar|copier|kopieren)$/i;
  const DOWNLOAD_LABEL = /^(download|download file|download as .{1,20}|preuzmi|скачать|завантажити|descargar|télécharger|herunterladen)$/i;
  // header text of a file: "report.pdf", a type label such as "Code · PY", or the word Markdown
  const FILE_EXT = 'md|markdown|txt|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|scss|m?js|cjs|jsx|tsx?|py|ipynb|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|pl|lua|r|sh|bash|ps1|bat|sql|tf|svg|mmd|mermaid|tex|log|diff|patch|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|png|jpe?g|gif|webp|bmp|ico|mp3|wav|mp4|webm|mov|zip|tar|gz|7z|parquet|sqlite|db|bin';
  const NAME_RE = new RegExp('^[^\\\\/:*?"<>|\\n]{1,120}\\.(?:' + FILE_EXT + ')$', 'i'); // a whole element that is a file name
  const TYPE_RE = new RegExp('[·•∙]\\s*(' + FILE_EXT + '|python|javascript|typescript|text)(?![a-z0-9])', 'i');
  const MD_HINT = /\.(?:md|markdown)\b|\bmd\b|\bmarkdown\b/i; // header text of a Markdown document panel
  const TYPE_ALIAS = { markdown: 'md', python: 'py', javascript: 'js', typescript: 'ts', text: 'txt' };
  const CLOSE_LABEL = /^(close|close panel|dismiss|zatvori|закрыть|закрити|cerrar|fermer|schlie(?:ß|ss)en|x|\u00d7)$/i; // the panel's X button
  const HEADER_MAX_TEXT = 400;   // a panel header is short; message action bars and long blocks are not
  const HEADER_MAX_DEPTH = 8;    // how far up from the Copy button the header is searched
  const CAPTURE_TIMEOUT = 1500;  // ms to wait for the panel's Copy button to write the clipboard
  const DOWNLOAD_TIMEOUT = 8000; // ms to wait for the Download button to start a download
  const EDIT_LIMIT = 1000000;    // larger text files are sent unchanged, without the editor
  const TEXT_LIMIT = 4096;       // Telegram message length
  const ENC_LIMIT = 6000;        // longest URL-encoded text put into a share link
  const BTN_CLASS = 'vm-tg-btn';
  const MENU_TRIGGER_CLASS = 'vm-tg-menu-trigger-hidden';
  const STYLE_ID = 'vm-tg-style';

  // ---------- clipboard capture ----------
  let capture = null; // while we press Copy ourselves: (text) => void

  // ---------- download capture ----------
  let grab = null; // while we press Download ourselves: (url, name) => void
  const blobs = new Map(); // blob: URLs created during a capture, so they need no fetch (CSP) and survive revoke

  function installDownloadHooks() {
    // true when the click was a download and we took it
    const take = (a) => {
      if (!grab || !a) return false;
      const href = a.href || '';
      if (!href || !(a.hasAttribute('download') || /^(blob|data):/i.test(href))) return false;
      grab(href, a.getAttribute('download') || '');
      return true;
    };
    try {
      const A = window.HTMLAnchorElement && window.HTMLAnchorElement.prototype;
      if (A && !A.__vmTgHooked) {
        const click = A.click;
        const dispatch = A.dispatchEvent;
        A.click = function () {
          if (take(this)) return undefined;
          return click.apply(this, arguments);
        };
        A.dispatchEvent = function (ev) {
          if (ev && ev.type === 'click' && take(this)) return false;
          return dispatch.apply(this, arguments);
        };
        A.__vmTgHooked = true;
      }
      // real clicks on a link, e.g. one the page's handler clicks through another path
      document.addEventListener('click', (e) => {
        const a = e.target && e.target.closest && e.target.closest('a[href]');
        if (take(a)) e.preventDefault();
      }, true);
      const create = window.URL && window.URL.createObjectURL;
      if (typeof create === 'function') {
        window.URL.createObjectURL = function (obj) {
          const url = create.apply(this, arguments);
          if (grab && obj instanceof Blob) blobs.set(url, obj);
          return url;
        };
      }
      const open = window.open;
      if (typeof open === 'function') {
        window.open = function (url) {
          if (grab && url) { grab(String(url), ''); return null; }
          return open.apply(this, arguments);
        };
      }
    } catch (e) {
      log('download hooks failed', e);
    }
  }

  function nameFromDisposition(v) {
    const star = /filename\*\s*=\s*[\w-]+''([^;]+)/i.exec(v || '');
    if (star) {
      try { return decodeURIComponent(star[1].trim()); } catch (e) { log('bad filename*', e); }
    }
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(v || '');
    return plain ? (plain[1] || plain[2] || '').trim() : '';
  }

  async function fetchFile(url, name) {
    if (blobs.has(url)) return { blob: blobs.get(url), name };
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const fromHeader = nameFromDisposition(res.headers.get('content-disposition'));
    return { blob: await res.blob(), name: name || fromHeader };
  }

  // Resolves with { blob, name } or null.
  function captureDownload(btn) {
    if (!btn) return Promise.resolve(null);
    return new Promise((resolve) => {
      let timer = null;
      const finish = (result) => {
        clearTimeout(timer);
        grab = null;
        blobs.clear();
        resolve(result);
      };
      const read = (url, name) => fetchFile(url, name).then(finish, (e) => { log('download read failed', e); finish(null); });
      if (btn.tagName === 'A' && btn.href) return read(btn.href, btn.getAttribute('download') || '');
      timer = setTimeout(() => finish(null), DOWNLOAD_TIMEOUT);
      grab = (url, name) => {
        clearTimeout(timer);
        grab = null;
        read(url, name); // started synchronously: the page may revoke the URL right after the click
      };
      try {
        btn.click();
      } catch (e) {
        log('download click failed', e);
        finish(null);
      }
    });
  }

  function installHooks() {
    installDownloadHooks();
    try {
      const P = window.Clipboard && window.Clipboard.prototype;
      if (P && !P.__vmTgHooked) {
        const writeText = P.writeText;
        const write = P.write;
        if (typeof writeText === 'function') {
          P.writeText = function (t) {
            if (capture) { capture(String(t)); return Promise.resolve(); }
            return writeText.apply(this, arguments);
          };
        }
        if (typeof write === 'function') {
          P.write = function (items) {
            if (capture) {
              try {
                const item = items && items[0];
                if (item && item.types.includes('text/plain')) {
                  const done = capture;
                  item.getType('text/plain').then((b) => b.text()).then(done, () => {});
                  return Promise.resolve();
                }
              } catch (e) { log('clipboard.write hook', e); }
            }
            return write.apply(this, arguments);
          };
        }
        P.__vmTgHooked = true;
      }
      if (typeof document.execCommand === 'function' && !document.execCommand.__vmTg) {
        const exec = document.execCommand;
        const wrapped = function (cmd) {
          if (capture && String(cmd).toLowerCase() === 'copy') {
            const a = document.activeElement;
            let t = '';
            if (a && typeof a.value === 'string' && typeof a.selectionStart === 'number') t = a.value.slice(a.selectionStart, a.selectionEnd);
            if (!t) t = String(window.getSelection());
            if (t) { capture(t); return true; }
          }
          return exec.apply(this, arguments);
        };
        wrapped.__vmTg = true;
        document.execCommand = wrapped;
      }
    } catch (e) {
      log('hooks failed', e);
    }
  }

  function captureCopy(btn) {
    return new Promise((resolve) => {
      if (!btn) return resolve('');
      const timer = setTimeout(() => { capture = null; resolve(''); }, CAPTURE_TIMEOUT);
      capture = (t) => { clearTimeout(timer); capture = null; resolve(t); };
      try {
        btn.click();
      } catch (e) {
        clearTimeout(timer);
        capture = null;
        resolve('');
      }
    });
  }

  // ---------- rendered DOM -> Markdown (fallback source) ----------
  const SKIP = new Set(['SCRIPT', 'STYLE', 'BUTTON', 'SVG', 'NOSCRIPT', 'TEMPLATE', 'INPUT', 'SELECT', 'TEXTAREA']);
  const INLINE = new Set(['A', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'CODE', 'DEL', 'S', 'IMG', 'SMALL', 'SUB', 'SUP', 'MARK']);
  const isInline = (x) => !!x && (x.nodeType === 3 || (x.nodeType === 1 && INLINE.has(x.tagName.toUpperCase())));

  function domToMd(root) {
    function inline(node) {
      let s = '';
      for (const c of node.childNodes) s += walk(c);
      return s;
    }
    const block = (s) => '\n\n' + s.trim() + '\n\n';
    const wrap = (n, mark) => { const t = inline(n).trim(); return t ? mark + t + mark : ''; };

    function list(el) {
      const ordered = el.tagName.toUpperCase() === 'OL';
      let i = parseInt(el.getAttribute('start'), 10) || 1;
      const lines = [];
      for (const li of el.children) {
        if (li.tagName.toUpperCase() !== 'LI') continue;
        const marker = ordered ? (i++) + '. ' : '- ';
        const pad = ' '.repeat(marker.length);
        let body = '';
        for (const c of li.childNodes) {
          const t = c.nodeType === 1 ? c.tagName.toUpperCase() : '';
          body += t === 'UL' || t === 'OL' ? '\n' + list(c) + '\n' : walk(c);
        }
        body = body.trim().replace(/\n{3,}/g, '\n\n');
        lines.push(marker + body.split('\n').map((l, k) => (k && l ? pad + l : l)).join('\n'));
      }
      return lines.join('\n');
    }

    function table(t) {
      const rows = [...t.querySelectorAll('tr')].map((tr) =>
        [...tr.children]
          .filter((c) => /^(TD|TH)$/i.test(c.tagName))
          .map((c) => inline(c).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')));
      if (!rows.length) return '';
      const w = Math.max(...rows.map((r) => r.length));
      const fmt = (r) => '| ' + Array.from({ length: w }, (_, i) => r[i] ?? '').join(' | ') + ' |';
      return [fmt(rows[0]), '|' + ' --- |'.repeat(w), ...rows.slice(1).map(fmt)].join('\n');
    }

    function walk(n) {
      if (n.nodeType === 3) {
        const v = n.nodeValue;
        if (!v.trim()) return isInline(n.previousSibling) && isInline(n.nextSibling) ? ' ' : '';
        return v.replace(/[ \t\n\r]+/g, ' ');
      }
      if (n.nodeType !== 1) return '';
      const tag = n.tagName.toUpperCase();
      if (SKIP.has(tag)) return '';
      switch (tag) {
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
          return block('#'.repeat(Number(tag[1])) + ' ' + inline(n).trim());
        case 'P': return block(inline(n));
        case 'BR': return '  \n';
        case 'HR': return '\n\n---\n\n';
        case 'STRONG': case 'B': return wrap(n, '**');
        case 'EM': case 'I': return wrap(n, '*');
        case 'DEL': case 'S': return wrap(n, '~~');
        case 'CODE': return '`' + n.textContent + '`';
        case 'A': {
          const t = inline(n).trim();
          const href = n.getAttribute('href');
          return href && t ? '[' + t + '](' + href + ')' : t;
        }
        case 'IMG': {
          const src = n.getAttribute('src');
          return src ? '![' + (n.getAttribute('alt') || '') + '](' + src + ')' : '';
        }
        case 'PRE': {
          const code = n.querySelector('code') || n;
          const lang = (String(code.className).match(/language-([\w+#-]+)/) || [])[1] || '';
          return '\n\n```' + lang + '\n' + code.textContent.replace(/\n$/, '') + '\n```\n\n';
        }
        case 'BLOCKQUOTE':
          return block(inline(n).trim().split('\n').map((l) => (l ? '> ' + l : '>')).join('\n'));
        case 'UL': case 'OL': return '\n\n' + list(n) + '\n\n';
        case 'TABLE': return '\n\n' + table(n) + '\n\n';
        case 'DIV': case 'SECTION': case 'ARTICLE': case 'MAIN': case 'ASIDE': case 'HEADER': case 'FOOTER':
          return '\n' + inline(n) + '\n';
        default: return inline(n);
      }
    }

    return walk(root).replace(/\n{3,}/g, '\n\n').trim();
  }

  // ---------- finding file panels and cards ----------
  const nameOf = (el) =>
    (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim();

  const BUTTONS = 'button, [role="button"], a[download]';
  const isCopy = (b) => COPY_LABEL.test(nameOf(b));
  const isDownload = (b) => DOWNLOAD_LABEL.test(nameOf(b));

  // textContent glues neighbouring elements together ("DOCXDownload"), so the text nodes are joined with spaces.
  function spacedText(el) {
    const walker = document.createTreeWalker(el, 4 /* SHOW_TEXT */);
    let s = '';
    while (walker.nextNode()) s += ' ' + walker.currentNode.nodeValue;
    return s.replace(/\s+/g, ' ').trim();
  }

  // A type label, a Markdown mark, or a title element that is exactly a file name (not a name mentioned in prose).
  function looksLikeFile(el) {
    const text = spacedText(el);
    if (MD_HINT.test(text) || TYPE_RE.test(text)) return true;
    return [...el.querySelectorAll('*')].some((c) =>
      !c.children.length && NAME_RE.test(c.textContent.trim()) && !c.closest('p, li, pre, code, td'));
  }

  // Walk up from a Copy or Download button to a small ancestor (panel header or file card): it holds a Close button or
  // its text marks a file. A code block in a message (header + sibling <pre>, no Close button) is not a file.
  function headerOf(actionBtn) {
    let el = actionBtn.parentElement;
    for (let d = 0; d < HEADER_MAX_DEPTH && el && el !== document.body; d++, el = el.parentElement) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > HEADER_MAX_TEXT) return null;
      const hasClose = [...el.querySelectorAll(BUTTONS)].some((b) => CLOSE_LABEL.test(nameOf(b)));
      if (!hasClose && !looksLikeFile(el)) continue;
      const codeBlock = !hasClose && el.parentElement && [...el.parentElement.children].some((c) => c.tagName === 'PRE');
      return codeBlock ? null : el;
    }
    return null;
  }

  function panelOf(header) {
    let el = header;
    for (let i = 0; i < 8 && el.parentElement && el.parentElement !== document.body; i++) {
      el = el.parentElement;
      if (el.offsetHeight >= window.innerHeight * 0.6) return el;
    }
    return header.parentElement || header;
  }

  function panelToMd(panel, header) {
    header.setAttribute('data-vm-tg-header', '');
    const clone = panel.cloneNode(true);
    header.removeAttribute('data-vm-tg-header');
    const h = clone.querySelector('[data-vm-tg-header]');
    if (h) h.remove();
    clone.querySelectorAll('.' + BTN_CLASS).forEach((x) => x.remove());
    return domToMd(clone);
  }

  // Trims a file name to a safe length without losing its extension.
  function cleanName(s) {
    const full = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim();
    const m = full.match(/^(.*?)(\.[A-Za-z0-9]{1,10})?$/);
    const base = (m ? m[1] : full).slice(0, 80).trim();
    return base ? base + ((m && m[2]) || '') : '';
  }

  // Text of the header's elements, without our button and without the page's action buttons.
  function headerParts(header) {
    return [...header.querySelectorAll('*')]
      .filter((c) => !c.children.length && !c.closest('.' + BTN_CLASS))
      .map((c) => c.textContent.replace(/\s+/g, ' ').trim())
      .filter((t) => t && !COPY_LABEL.test(t) && !DOWNLOAD_LABEL.test(t) && !CLOSE_LABEL.test(t));
  }

  // The Close button may sit in a button group that does not hold the title: climb to the first ancestor naming a file.
  function titleBar(header) {
    let el = header;
    for (let d = 0; d < HEADER_MAX_DEPTH && el && el !== document.body; d++, el = el.parentElement) {
      if (spacedText(el).length > HEADER_MAX_TEXT) break;
      if (looksLikeFile(el)) return el;
    }
    return header;
  }

  // File name guessed from the header, used when the download itself does not give one.
  function fileNameOf(header, panel) {
    const parts = headerParts(header);
    const exact = parts.find((t) => NAME_RE.test(t));
    if (exact) return cleanName(exact);
    const text = spacedText(header);
    const type = (text.match(TYPE_RE) || [])[1];
    let ext = type ? type.toLowerCase() : (MD_HINT.test(text) ? 'md' : 'txt');
    ext = TYPE_ALIAS[ext] || ext;
    const heading = ext === 'md' && panel.querySelector('h1, h2');
    // the first header text that is not just the type label ("Title · PY" -> "Title")
    const label = parts.map((t) => t.split(/\s*[·•∙]/)[0].trim())
      .find((t) => t && t.length <= 80 && !/^(code|document|image|file|markdown|[·•∙])$/i.test(t));
    const base = cleanName((heading && heading.textContent) || label) || 'claude-document';
    return base.toLowerCase().endsWith('.' + ext) ? base : base + '.' + ext;
  }

  // Returns the file content as a string, or null for binary and very large files.
  async function readText(blob) {
    if (blob.size > EDIT_LIMIT) return null;
    try {
      const t = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
      return t.includes('\u0000') ? null : t;
    } catch (e) {
      return null;
    }
  }

  const sizeOf = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

  // ---------- UI ----------
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat().filter((k) => k !== false)) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return e;
  }

  function planeIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', '16');
    s.setAttribute('height', '16');
    s.setAttribute('fill', 'currentColor');
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M2.01 21 23 12 2.01 3 2 10l15 2-15 2z');
    s.append(p);
    return s;
  }

  function downloadIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', '16');
    s.setAttribute('height', '16');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M12 3v12m-5-5 5 5 5-5M5 21h14');
    s.append(p);
    return s;
  }

  const CSS = `
    .vm-tg-overlay {
      position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
      background: rgba(0, 0, 0, 0.5); color-scheme: light dark;
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .vm-tg-box {
      width: min(680px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow: auto; box-sizing: border-box;
      padding: 16px; border-radius: 12px; display: flex; flex-direction: column; gap: 10px;
      background: light-dark(#fff, #262624); color: light-dark(#1f1e1d, #f0eee6);
      border: 1px solid light-dark(#d9d6cc, #4a4944); box-shadow: 0 10px 40px rgba(0, 0, 0, 0.35);
    }
    .vm-tg-box [hidden] { display: none; }
    .vm-tg-box h2 { margin: 0; font-size: 16px; font-weight: 600; }
    .vm-tg-box textarea, .vm-tg-box input[type="text"] {
      width: 100%; box-sizing: border-box; padding: 8px; border-radius: 8px; resize: vertical;
      background: light-dark(#faf9f5, #1f1e1d); color: inherit; border: 1px solid light-dark(#d9d6cc, #4a4944);
      font: inherit;
    }
    .vm-tg-box .vm-tg-body { font: 12.5px/1.45 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; }
    .vm-tg-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .vm-tg-row.vm-tg-end { justify-content: flex-end; }
    .vm-tg-grow { flex: 1 1 160px; min-width: 0; }
    .vm-tg-radio { display: inline-flex; gap: 4px; align-items: center; cursor: pointer; }
    .vm-tg-muted { opacity: 0.7; font-size: 12.5px; }
    .vm-tg-box button {
      padding: 7px 12px; border-radius: 8px; cursor: pointer; font: inherit;
      background: light-dark(#f0eee6, #3a3935); color: inherit; border: 1px solid light-dark(#d9d6cc, #4a4944);
    }
    .vm-tg-box button:hover { filter: brightness(0.95); }
    .vm-tg-box button.vm-tg-primary { background: #229ed9; border-color: #229ed9; color: #fff; }
    .${BTN_CLASS} {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex: none; box-sizing: border-box;
      min-height: 32px; padding: 0 10px; margin: 0 6px 0 0; border-radius: 8px; cursor: pointer;
      background: transparent; color: inherit; font: inherit; font-size: 14px;
      border: 1px solid rgba(128, 128, 128, 0.45);
    }
    .${BTN_CLASS}:hover { background: rgba(128, 128, 128, 0.18); }
    .${BTN_CLASS} svg { flex: none; }
    .${MENU_TRIGGER_CLASS} { display: none !important; }
  `;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function download(file) {
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: file.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function copyText(t) {
    try {
      navigator.clipboard.writeText(t).catch(() => legacyCopy(t));
    } catch (e) {
      legacyCopy(t);
    }
  }

  function legacyCopy(t) {
    const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = t;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { log('legacy copy failed', e); }
    ta.remove();
  }

  // Returns false when the browser blocked the new tab. `text` goes into "url": Telegram needs it non-empty.
  function openShare(target, text) {
    const link = 'tg://msg_url?url=' + encodeURIComponent(text);
    if (target === 'app') {
      const a = h('a', { href: link });
      document.body.append(a);
      a.click();
      a.remove();
      return true;
    }
    const w = window.open('https://web.telegram.org/k/#?tgaddr=' + encodeURIComponent(link), '_blank');
    if (w) w.opener = null;
    return !!w;
  }

  let modal = null;
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeModal(); } };

  function closeModal() {
    if (!modal) return;
    modal.remove();
    modal = null;
    document.removeEventListener('keydown', onKey, true);
  }

  function openModal({ text, blob, name: fileName, source }) {
    closeModal();
    ensureStyle();

    const comment = h('textarea', { rows: '2', placeholder: 'Comment (optional)' });
    const body = h('textarea', { class: 'vm-tg-body', rows: '12', spellcheck: 'false' });
    const editable = text != null;
    body.value = editable ? text : '';
    const initial = body.value;
    const isProse = /\.(md|markdown|txt)$/i.test(fileName);
    const fname = h('input', { type: 'text', class: 'vm-tg-grow' });
    fname.value = fileName;
    const count = h('span', { class: 'vm-tg-muted' });
    const status = h('div', { class: 'vm-tg-muted' });
    const setStatus = (s) => { status.textContent = s; };
    const radio = (val, label, checked) =>
      h('label', { class: 'vm-tg-radio' }, h('input', { type: 'radio', name: 'vm-tg-mode', value: val, checked }), label);
    const textRadio = radio('text', 'Text', editable && isProse);
    const fileRadio = radio('file', 'File', !(editable && isProse));
    body.hidden = !editable;
    textRadio.hidden = !editable;
    const mode = () => (modal.querySelector('input[name="vm-tg-mode"]:checked') || {}).value;

    const msgOf = () => {
      const c = comment.value.trim();
      const t = body.value.replace(/\s+$/, '');
      return c ? c + '\n\n' + t : t;
    };
    const tooLong = (m) => m.length > TEXT_LIMIT || encodeURIComponent(m).length > ENC_LIMIT;
    const refresh = () => {
      const m = msgOf();
      count.textContent = editable
        ? m.length + ' chars' + (tooLong(m) ? ' - too long for one message, will go as file' : '')
        : fileName + ' - ' + sizeOf(blob.size);
    };
    comment.addEventListener('input', refresh);
    body.addEventListener('input', refresh);

    async function send(target) {
      const content = body.value.replace(/\s+$/, '');
      const caption = comment.value.trim();
      let m = mode();
      if (editable && !content) return setStatus('Nothing to send.');
      const msg = msgOf();
      if (m === 'text' && tooLong(msg)) {
        m = 'file';
        fileRadio.querySelector('input').checked = true;
      }
      if (m === 'text') {
        copyText(msg);
        return setStatus(openShare(target, msg)
          ? 'Telegram opened and the text is on the clipboard. Pick the chat; if the message box is empty, paste with Ctrl+V.'
          : 'New tab was blocked: allow pop-ups for claude.ai or use the App button. The text is on the clipboard.');
      }
      const name = cleanName(fname.value) || fileName;
      // the original bytes unless the text was edited here (or there is no downloaded file)
      const data = blob && body.value === initial ? blob : new Blob([body.value]);
      const type = (blob && blob.type) || (/\.(md|markdown)$/i.test(name) ? 'text/markdown' : editable ? 'text/plain' : 'application/octet-stream');
      const file = new File([data], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], text: caption || undefined });
          return setStatus('Shared.');
        } catch (e) {
          if (e && e.name === 'AbortError') return setStatus('Cancelled.');
          log('share failed, using download', e);
        }
      }
      download(file);
      copyText(caption || name);
      setStatus(openShare(target, caption || name)
        ? 'Saved ' + name + '. In Telegram pick the chat, then attach the file (paperclip or drag and drop).'
        : 'Saved ' + name + '. New tab was blocked: allow pop-ups for claude.ai or use the App button, then attach the file.');
    }

    async function copy() {
      const m = msgOf();
      try {
        await navigator.clipboard.writeText(m);
      } catch (e) {
        body.focus();
        body.select();
        document.execCommand('copy');
      }
      setStatus('Copied to clipboard.');
    }

    const overlay = h('div', { class: 'vm-tg-overlay' },
      h('div', { class: 'vm-tg-box', role: 'dialog', 'aria-label': 'Share to Telegram' },
        h('h2', {}, 'Share to Telegram'),
        comment,
        body,
        h('div', { class: 'vm-tg-row' },
          h('span', { class: 'vm-tg-muted' }, 'Send as:'), textRadio, fileRadio,
          h('span', { class: 'vm-tg-muted' }, 'File name:'), fname),
        count,
        status,
        h('div', { class: 'vm-tg-row vm-tg-end' },
          h('button', { type: 'button', onclick: closeModal }, 'Close'),
          editable && h('button', { type: 'button', onclick: copy }, 'Copy'),
          h('button', { type: 'button', onclick: () => send('web') }, 'Telegram Web'),
          h('button', { type: 'button', class: 'vm-tg-primary', onclick: () => send('app') }, 'Telegram App'))));

    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeModal(); });
    overlay.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    overlay.addEventListener('keyup', (e) => e.stopPropagation());
    overlay.addEventListener('keypress', (e) => e.stopPropagation());
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    modal = overlay;
    setStatus({
      download: 'Source: the Download button.',
      copy: 'Source: the Copy button.',
      dom: 'Source: converted from the rendered panel, check the text before sending.',
    }[source]);
    refresh();
    comment.focus();
  }

  // ---------- button in the panel header ----------
  let busy = false;

  async function readFile(header) {
    const own = [...header.querySelectorAll(BUTTONS)].filter((b) => !b.classList.contains(BTN_CLASS));
    const copyBtn = own.find(isCopy);
    const downloadBtn = own.find(isDownload);
    const panel = panelOf(header);
    const guess = fileNameOf(titleBar(header), panel);
    const isMd = /\.(md|markdown)$/i.test(guess);

    const byDownload = async () => {
      const got = await captureDownload(downloadBtn);
      if (!got) return null;
      const name = cleanName(got.name) || guess;
      return { blob: got.blob, text: await readText(got.blob), name, source: 'download' };
    };
    const byCopy = async () => {
      const text = await captureCopy(copyBtn);
      return text ? { text, blob: null, name: guess, source: 'copy' } : null;
    };

    // Markdown: the Copy button gives the source. Everything else: the download is the real file.
    for (const read of isMd ? [byCopy, byDownload] : [byDownload, byCopy]) {
      const file = await read();
      if (file) return file;
    }
    if (isMd) {
      const text = panelToMd(panel, header);
      if (text) return { text, blob: null, name: guess, source: 'dom' };
    }
    return null;
  }

  async function onShare(e, header) {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    busy = true;
    try {
      const file = await readFile(header);
      if (!file) return window.alert('Telegram Share: could not read this file. Open it in the side panel and try again.');
      log('source', file.source, file.name);
      openModal(file);
    } catch (err) {
      console.error('[tg-share]', err);
    } finally {
      busy = false;
    }
  }

  // The Copy control may be a split button (Copy + chevron menu): put ours in front of the whole group.
  function groupOf(copyBtn, header) {
    let g = copyBtn;
    while (g.parentElement && g.parentElement !== header && g.parentElement.querySelectorAll(BUTTONS).length <= 2) {
      g = g.parentElement;
    }
    return g;
  }

  function isOpenMenu(el) {
    return !el.hidden && el.getAttribute('aria-hidden') !== 'true' &&
      el.getAttribute('data-state') !== 'closed';
  }

  function menuTriggerOf(copyBtn, header) {
    const group = groupOf(copyBtn, header);
    const controls = [...group.querySelectorAll(BUTTONS)];
    return controls.find((b) => b !== copyBtn &&
      (b.hasAttribute('aria-haspopup') || b.hasAttribute('aria-expanded'))) ||
      controls.find((b) => b !== copyBtn) ||
      (copyBtn.hasAttribute('aria-haspopup') ? copyBtn : null);
  }

  async function onDownload(e, header, button) {
    e.preventDefault();
    e.stopPropagation();

    const own = [...header.querySelectorAll(BUTTONS)].filter((b) => !b.classList.contains(BTN_CLASS));
    const direct = own.find((b) => isDownload(b) && !b.closest('[role="menu"], [role="listbox"]'));
    if (direct) {
      direct.click();
      return;
    }

    const copyBtn = own.find(isCopy);
    if (!copyBtn) {
      button.title = 'Could not find Claude\'s Copy/Download controls';
      return;
    }

    const trigger = menuTriggerOf(copyBtn, header);
    if (!trigger) {
      button.title = 'Could not find the file actions menu';
      return;
    }

    const menuId = trigger.getAttribute('aria-controls');
    trigger.click();

    let item = null;
    for (let attempt = 0; attempt < 30 && !item; attempt++) {
      const referenced = menuId ? document.getElementById(menuId) : null;
      const menus = referenced
        ? [referenced]
        : [...document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content][data-state="open"]')]
          .filter(isOpenMenu);
      for (const menu of menus) {
        item = [...menu.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[download]')]
          .find(isDownload) || null;
        if (item) break;
      }
      if (!item) await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (!item) {
      button.title = 'Download was not found in Claude\'s file menu';
      log('Download menu item not found', header);
      return;
    }

    item.click();
    button.title = 'Download file';
  }

  function inject(actionBtn, header) {
    ensureStyle();
    const own = [...header.querySelectorAll(BUTTONS)].filter((b) => !b.classList.contains(BTN_CLASS));
    const copyBtn = own.find(isCopy) || actionBtn;
    const hasDirectDownload = own.some((b) =>
      isDownload(b) && !b.closest('[role="menu"], [role="listbox"]'));
    const group = groupOf(copyBtn, header);
    const menuTrigger = !hasDirectDownload ? menuTriggerOf(copyBtn, header) : null;
    if (menuTrigger) {
      menuTrigger.classList.add(MENU_TRIGGER_CLASS);
      menuTrigger.setAttribute('aria-hidden', 'true');
      menuTrigger.tabIndex = -1;
    }

    const telegram = h('button', {
      type: 'button', class: BTN_CLASS, title: 'Share to Telegram', 'aria-label': 'Share to Telegram',
    });
    telegram.append(planeIcon(), h('span', {}, 'Telegram'));
    telegram.addEventListener('click', (e) => onShare(e, header));

    group.parentElement.insertBefore(telegram, group);

    if (!hasDirectDownload) {
      const download = h('button', {
        type: 'button', class: BTN_CLASS, title: 'Download file', 'aria-label': 'Download file',
      }, downloadIcon(), h('span', {}, 'Download'));
      download.addEventListener('click', (e) => onDownload(e, header, download));
      group.parentElement.insertBefore(download, group);
    }

    log('buttons added', header);
  }

  function scan() {
    for (const btn of document.querySelectorAll(BUTTONS)) {
      if (btn.classList.contains(BTN_CLASS) || !(isCopy(btn) || isDownload(btn)) || btn.closest('pre')) continue;
      const header = headerOf(btn);
      if (!header || header.querySelector('.' + BTN_CLASS)) continue;
      inject(btn, header);
    }
  }

  // Console helper (page world): tgShareDebug() lists every Copy/Download button, whether a header was found for it and the
  // ancestor chain, so the selectors above can be fixed when claude.ai changes its markup.
  window.tgShareDebug = function () {
    const out = [];
    for (const btn of document.querySelectorAll(BUTTONS)) {
      if (!isCopy(btn) && !isDownload(btn)) continue;
      const chain = [];
      for (let el = btn, d = 0; el && el !== document.body && d < 10; el = el.parentElement, d++) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        chain.push({
          el: el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''),
          textLen: text.length,
          file: looksLikeFile(el),
          close: [...el.querySelectorAll(BUTTONS)].some((b) => CLOSE_LABEL.test(nameOf(b))),
          preSibling: !!(el.parentElement && [...el.parentElement.children].some((c) => c.tagName === 'PRE')),
          text: text.slice(0, 60),
        });
      }
      const header = headerOf(btn);
      out.push({ button: btn.outerHTML.slice(0, 200), headerFound: !!header, hasShareButton: !!(header && header.querySelector('.' + BTN_CLASS)), chain });
    }
    console.log('[tg-share] ' + out.length + ' Copy/Download button(s)');
    out.forEach((o, i) => { console.log(i, o.button, 'header:', o.headerFound, 'ours:', o.hasShareButton); console.table(o.chain); });
    return out;
  };

  let timer = null;
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 300);
  };

  installHooks();

  function start() {
    scan();
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
