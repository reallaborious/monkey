// ==UserScript==
// @name         YouTube: Hover Buttons 1.2.1
// @namespace    wifey-yt-hover-buttons
// @version      1.2.1
// @description  Hover buttons on thumbnails: Add to queue, Watch later, Add to playlist, custom playlist, Not interested, Don't recommend channel
// @author       reallaborious
// @match        https://www.youtube.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNmMDAiLz48cGF0aCBkPSJNMTIgMThsMjAgMTQtMjAgMTR6IiBmaWxsPSIjZmZmIi8+PHBhdGggZD0iTTM0IDE4bDE4IDE0LTE4IDE0eiIgZmlsbD0iI2ZmZiIgZmlsbC1vcGFjaXR5PSIuNzUiLz48L3N2Zz4=
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  const DEBUG = true; // console prefix: [YTW]

  // Menu position (0-based, top to bottom) used when text matching is not available/fails.
  // "re" = text matcher (English + Russian) tried first, index is the fallback.
  const ACTIONS = {
    queue:         { idx: 0, title: 'Add to queue' },
    later:         { idx: 1, title: 'Watch later' },
    playlist:      { idx: 2, title: 'Add to playlist' },
    notinterested: { idx: 5, title: 'Not interested', re: /не интересует|not interested/i },
    nochannel:     { idx: 6, title: "Don't recommend channel", re: /не рекомендовать|don.?t recommend/i },
  };
  const ROW_1 = ['queue', 'later', 'playlist'];
  const ROW_2 = ['notinterested', 'nochannel'];
  const ROW_3 = ['customlist'];

  // Optional default. Paste a playlist URL (or just its ID) here.
  // The Violentmonkey menu command can override this without editing the script.
  const CUSTOM_PLAYLIST_URL = '';
  const CUSTOM_PLAYLIST_KEY = 'youtube-hover-buttons:custom-playlist';
  const CUSTOM_BUTTON_TITLE = 'Add video to configured playlist';
  const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const ITEM_ROOT =
    'yt-lockup-view-model, ytd-compact-video-renderer, ytd-video-renderer, ' +
    'ytd-grid-video-renderer, ytd-rich-item-renderer';
  const THUMB = 'yt-thumbnail-view-model, ytd-thumbnail';
  const MENU_ITEM =
    'ytd-menu-service-item-renderer, ytd-menu-navigation-item-renderer, ' +
    'yt-list-item-view-model, [role="menuitem"]';

  const ICONS = {
    queue: 'M4 10h12v2H4zm0-4h12v2H4zm0 8h8v2H4zm10 0v6l5-3z',
    later:
      'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm4.2 14.2L11 13V7h1.5v5.2l4.5 2.7-.8 1.3z',
    playlist:
      'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2zm0 15l-5-2.18L7 18V5h10v13z',
    notinterested:
      'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zM4 12c0-4.42 3.58-8 8-8 1.85 0 3.55.63 4.9 1.69L5.69 16.9A7.902 7.902 0 014 12zm8 8c-1.85 0-3.55-.63-4.9-1.69L18.31 7.1A7.902 7.902 0 0120 12c0 4.42-3.58 8-8 8z',
    nochannel:
      'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zM7 11h10v2H7z',
    customlist: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
  };

  const log = (...a) => DEBUG && console.log('[YTW]', ...a);

  function playlistIdFromValue(value) {
    const input = String(value || '').trim();
    if (!input) return null;
    if (/^[A-Za-z0-9_-]+$/.test(input)) return input;

    let url;
    try {
      url = new URL(input, 'https://www.youtube.com');
    } catch {
      return null;
    }
    const hosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
    if (url.protocol !== 'https:' || !hosts.has(url.hostname)) return null;
    return url.searchParams.get('list') || null;
  }

  function configuredPlaylistUrl() {
    try {
      return String(GM_getValue(CUSTOM_PLAYLIST_KEY, CUSTOM_PLAYLIST_URL) || CUSTOM_PLAYLIST_URL).trim();
    } catch {
      return CUSTOM_PLAYLIST_URL.trim();
    }
  }

  function configureCustomPlaylist() {
    const current = configuredPlaylistUrl();
    const value = page.prompt(
      'Paste the YouTube playlist URL or playlist ID for the custom hover button. Leave empty to use CUSTOM_PLAYLIST_URL in the script.',
      current
    );
    if (value === null) return;

    const normalized = value.trim();
    if (normalized && !playlistIdFromValue(normalized)) {
      page.alert('Enter a YouTube playlist URL containing a list= parameter, or paste the playlist ID.');
      return;
    }

    try {
      GM_setValue(CUSTOM_PLAYLIST_KEY, normalized);
      page.alert(normalized ? 'Custom playlist saved.' : 'Custom playlist override cleared.');
    } catch (error) {
      page.alert('Could not save the custom playlist setting: ' + String(error.message || error));
    }
  }

  try {
    GM_registerMenuCommand('Configure custom playlist', configureCustomPlaylist);
  } catch (error) {
    log('could not register custom playlist command', error);
  }

  // Style is keyed on the data attribute (not a class): YouTube may overwrite the class attribute on re-render.
  const CSS_ID = 'ytw-style';
  const CSS_TEXT = `
    [data-ytw] { position: relative; }
    .ytw-bar {
      position: absolute; top: 8px; left: 8px; z-index: 2000;
      display: flex; flex-direction: column; gap: 6px;
      opacity: 0; transition: opacity .12s;
    }
    [data-ytw]:hover > .ytw-bar { opacity: 1; }
    .ytw-row { display: flex; gap: 6px; }
    .ytw-btn {
      width: 40px; height: 40px; padding: 0; border: 0; border-radius: 6px;
      background: rgba(0,0,0,.85); cursor: pointer;
      display: flex; align-items: center; justify-content: center;
    }
    .ytw-btn:hover { background: rgba(70,70,70,.95); }
    .ytw-row.neg .ytw-btn { background: rgba(90,10,10,.88); }
    .ytw-row.neg .ytw-btn:hover { background: rgba(140,20,20,.95); }
    .ytw-btn svg { width: 28px; height: 28px; fill: #fff; pointer-events: none; }
    .ytw-row.custom .ytw-btn { background: rgba(20,75,45,.92); }
    .ytw-row.custom .ytw-btn:hover { background: rgba(25,115,65,.96); }
    .ytw-btn[data-state="success"] { background: rgba(20,130,60,.98) !important; }
    .ytw-btn[data-state="error"] { background: rgba(130,20,20,.96) !important; }
    html.ytw-busy tp-yt-iron-dropdown { opacity: 0 !important; pointer-events: none !important; }
  `;

  function ensureStyle() {
    if (document.getElementById(CSS_ID)) return;
    const css = document.createElement('style');
    css.id = CSS_ID;
    css.textContent = CSS_TEXT;
    (document.head || document.documentElement).appendChild(css);
  }

  const visible = (el) => !!(el && el.getClientRects().length);

  function press(el) {
    const o = { bubbles: true, cancelable: true, composed: true, view: page };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.click();
  }

  function waitFor(fn, timeout = 2500) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      (function tick() {
        const r = fn();
        if (r) return resolve(r);
        if (performance.now() - t0 > timeout) return resolve(null);
        setTimeout(tick, 40);
      })();
    });
  }

  function findMenuButton(root, thumb) {
    const direct = root.querySelector(
      '[class*="menu-button"] button, ytd-menu-renderer yt-icon-button button, ' +
      'ytd-menu-renderer button#button, ytd-menu-renderer button'
    );
    if (direct) return direct;
    const all = [...root.querySelectorAll('button')].filter(
      (b) => !b.closest('.ytw-bar') && !thumb.contains(b)
    );
    return all[all.length - 1] || null;
  }

  function openMenuItems() {
    const popup = document.querySelector('ytd-popup-container');
    if (!popup) return null;
    const items = [...popup.querySelectorAll(MENU_ITEM)]
      .filter(visible)
      .filter((i) => !i.parentElement.closest(MENU_ITEM)); // outermost only
    return items.length >= 3 ? items : null;
  }

  function cookie(name) {
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? hit.slice(name.length + 1) : null;
  }

  async function authHeader() {
    const time = Math.floor(Date.now() / 1000);
    const parts = [];
    for (const [scheme, name] of [
      ['SAPISIDHASH', 'SAPISID'],
      ['SAPISID1PHASH', '__Secure-1PAPISID'],
      ['SAPISID3PHASH', '__Secure-3PAPISID'],
    ]) {
      const value = cookie(name);
      if (!value) continue;
      const data = new TextEncoder().encode(time + ' ' + value + ' ' + page.location.origin);
      const digest = await page.crypto.subtle.digest('SHA-1', data);
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      parts.push(scheme + ' ' + time + '_' + hex);
    }
    return parts.join(' ');
  }

  const config = (key) => page.ytcfg && page.ytcfg.get ? page.ytcfg.get(key) : undefined;

  async function addVideoToPlaylist(videoId, playlistId) {
    const context = config('INNERTUBE_CONTEXT');
    if (!context) throw new Error('YouTube config not found. Reload the page and try again.');

    const headers = {
      'Content-Type': 'application/json',
      'X-Origin': page.location.origin,
      'X-Youtube-Client-Name': String(config('INNERTUBE_CONTEXT_CLIENT_NAME') || 1),
      'X-Youtube-Client-Version': String(config('INNERTUBE_CONTEXT_CLIENT_VERSION') || (context.client && context.client.clientVersion)),
    };
    const auth = await authHeader();
    if (!auth) throw new Error('YouTube session cookie not found. Confirm that you are signed in.');
    headers.Authorization = auth;
    headers['X-Goog-AuthUser'] = String(config('SESSION_INDEX') || 0);
    const delegatedSession = config('DELEGATED_SESSION_ID');
    if (delegatedSession) headers['X-Goog-PageId'] = delegatedSession;

    const fetcher = page.fetch || fetch;
    const response = await fetcher.call(page, '/youtubei/v1/browse/edit_playlist?prettyPrint=false', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({
        context,
        playlistId,
        actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }],
      }),
    });
    if (!response.ok) throw new Error('YouTube playlist request failed: HTTP ' + response.status);
    const json = await response.json();
    if (json.status !== 'STATUS_SUCCEEDED') {
      throw new Error('YouTube did not add the video (' + String(json.status || 'unknown status') + ').');
    }
    // STATUS_SUCCEEDED only says the request was accepted: YouTube can still drop the video silently,
    // so require the per-video confirmation (same check as youtube-list-adder).
    const results = Array.isArray(json.playlistEditResults) ? json.playlistEditResults : [];
    const confirmed = results.some((r) => r?.playlistEditVideoAddedResultData?.videoId === videoId);
    if (!confirmed) {
      throw new Error('YouTube accepted the request but did not confirm adding the video (it may already be in the playlist).');
    }
  }

  function videoIdFromRoot(root) {
    const links = [...root.querySelectorAll('a[href*="/watch"]')];
    for (const link of links) {
      try {
        const id = new URL(link.getAttribute('href'), page.location.origin).searchParams.get('v');
        if (id) return id;
      } catch {
        // Ignore malformed/recycled links.
      }
    }
    return null;
  }

  let running = false;

  async function runCustomPlaylist(button, root) {
    if (running) return log('busy, ignored');
    const playlistId = playlistIdFromValue(configuredPlaylistUrl());
    if (!playlistId) {
      page.alert('No custom playlist is configured. Use the userscript menu: Configure custom playlist.');
      return;
    }
    const videoId = videoIdFromRoot(root);
    if (!videoId) return log('video id NOT found in', root);

    running = true;
    button.disabled = true;
    button.title = 'Adding video to playlist…';
    button.dataset.state = '';
    try {
      await addVideoToPlaylist(videoId, playlistId);
      button.title = 'Added to playlist ' + playlistId;
      button.dataset.state = 'success';
      log('added video', videoId, 'to playlist', playlistId);
    } catch (error) {
      button.title = 'Could not add video: ' + String(error.message || error);
      button.dataset.state = 'error';
      log('custom playlist failed', error);
    } finally {
      setTimeout(() => {
        button.disabled = false;
        button.title = CUSTOM_BUTTON_TITLE;
        button.dataset.state = '';
        running = false;
      }, 1500);
    }
  }

  async function run(root, thumb, action) {
    log('click', action);
    if (running) return log('busy, ignored');
    const menuBtn = findMenuButton(root, thumb);
    if (!menuBtn) return log('menu button NOT found in', root);
    running = true;
    document.documentElement.classList.add('ytw-busy');
    try {
      press(menuBtn);
      const items = await waitFor(openMenuItems);
      if (!items) return log('menu items NOT found');
      log('menu items', items.map((i) => i.textContent.trim().slice(0, 30)));
      const a = ACTIONS[action];
      const item = (a.re && items.find((i) => a.re.test(i.textContent))) || items[a.idx];
      if (!item) return log('item NOT found for', action);
      const inner =
        item.querySelector('tp-yt-paper-item, [role="menuitem"], a, button, .yt-list-item-view-model__container') ||
        item;
      log('clicking', inner);
      press(inner);
    } finally {
      setTimeout(() => {
        document.documentElement.classList.remove('ytw-busy');
        running = false;
      }, 500);
    }
  }

  function makeButton(action, root, thumb) {
    const b = document.createElement('button');
    b.className = 'ytw-btn';
    const custom = action === 'customlist';
    b.title = custom ? CUSTOM_BUTTON_TITLE : ACTIONS[action].title;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', ICONS[action]);
    svg.appendChild(p);
    b.appendChild(svg);
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    b.addEventListener('click', (e) => {
      stop(e);
      if (custom) runCustomPlaylist(b, root);
      else run(root, thumb, action);
    }, true);
    b.addEventListener('mousedown', stop, true);
    b.addEventListener('pointerdown', stop, true);
    return b;
  }

  function makeRow(actions, root, thumb, extraClass) {
    const row = document.createElement('div');
    row.className = 'ytw-row' + (extraClass ? ' ' + extraClass : '');
    actions.forEach((a) => row.appendChild(makeButton(a, root, thumb)));
    return row;
  }

  function scan() {
    ensureStyle();
    document.querySelectorAll(THUMB).forEach((thumb) => {
      const root = thumb.closest(ITEM_ROOT);
      if (!root || !root.querySelector('a[href*="/watch"]')) return;

      // Existing bar must be a direct child and bound to the current root; otherwise rebuild.
      const existing = [...thumb.children].find((c) => c.classList && c.classList.contains('ytw-bar'));
      if (existing && existing._ytwRoot === root) {
        if (!thumb.hasAttribute('data-ytw')) thumb.setAttribute('data-ytw', '1');
        return;
      }
      if (existing) existing.remove();

      thumb.setAttribute('data-ytw', '1');
      const bar = document.createElement('div');
      bar.className = 'ytw-bar';
      bar._ytwRoot = root;
      bar.appendChild(makeRow(ROW_1, root, thumb));
      bar.appendChild(makeRow(ROW_2, root, thumb, 'neg'));
      bar.appendChild(makeRow(ROW_3, root, thumb, 'custom'));
      thumb.appendChild(bar);
    });
  }

  // Coalesce scans into one per animation frame.
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; scan(); });
  }

  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });

  // SPA navigation / data refresh events.
  ['yt-navigate-finish', 'yt-page-data-updated', 'yt-action', 'popstate'].forEach((ev) =>
    window.addEventListener(ev, schedule, true)
  );
  document.addEventListener('visibilitychange', schedule);

  // Fallback: catches attribute-only recycling (href/src changes) that the observer does not see.
  setInterval(scan, 1500);

  scan();
  log('loaded');
})();