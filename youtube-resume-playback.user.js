// ==UserScript==
// @name         YouTube: Resume Playback 1.0.2
// @namespace    local.youtube.resume-playback
// @version      1.0.2
// @description  Per-tab switch: after a reload, session restore or wake from suspend, continues the latest video from YouTube watch history at its saved position, inside its list (this tab's list or Watch later) when possible.
// @author       reallaborious
// @match        https://www.youtube.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNmMDAiLz48cGF0aCBkPSJNMTIgMThsMjAgMTQtMjAgMTR6IiBmaWxsPSIjZmZmIi8+PHBhdGggZD0iTTM0IDE4bDE4IDE0LTE4IDE0eiIgZmlsbD0iI2ZmZiIgZmlsbC1vcGFjaXR5PSIuNzUiLz48L3N2Zz4=
// @run-at       document-start
// @noframes
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const DEBUG = true; // console prefix: [YTR]

  // sessionStorage: per tab, survives reload and session restore. It holds only the switch and tab bookkeeping;
  // the playback position always comes from YouTube watch history, so it works across machines and OSes.
  const ON_KEY = 'ytr:on';
  const LAST_KEY = 'ytr:last';     // what this tab showed last: tells a reload/restore from a newly opened URL
  const ARRIVE_KEY = 'ytr:arrive'; // URL this script is navigating to: prevents a sync loop

  const TICK_MS = 2000;
  // Longer than the slowest background-tab timer throttling (once per minute).
  const WAKE_GAP_MS = 150000;
  const RETRY_MS = 3000;       // the network is often not up yet right after boot/wake
  const RETRIES = 20;
  const SAME_POSITION_S = 10;
  const FINISHED_PERCENT = 97;
  const PLAY_TRIES = 30;       // one per second
  const PLAYING_TICKS = 5;

  const log = (...a) => DEBUG && console.log('[YTR]', ...a);

  const store = {
    get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { sessionStorage.setItem(key, value); } catch (e) { log('storage failed', e); } },
    remove(key) { try { sessionStorage.removeItem(key); } catch (e) { log('storage failed', e); } },
  };

  const isOn = () => store.get(ON_KEY) === '1';
  const currentVideoId = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null);
  const currentList = () => new URLSearchParams(location.search).get('list');

  // Automatic triggers act only on the watch page and the home page.
  function pageKey() {
    if (location.pathname === '/') return 'home';
    const id = currentVideoId();
    return id ? 'watch:' + id : null;
  }

  function remember() {
    store.set(LAST_KEY, pageKey() || location.pathname);
  }

  const mainVideo = () => document.querySelector('video.html5-main-video') || document.querySelector('video');

  // ---------- YouTube data ----------

  async function fetchPageData(path) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + path);
    const html = await response.text();
    const m = html.match(/ytInitialData(?:"\])?\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/);
    if (!m) throw new Error('ytInitialData not found in ' + path);
    return JSON.parse(m[1]);
  }

  function seconds(text) {
    if (!/^\d+(:\d{2}){1,2}$/.test(text || '')) return 0;
    return text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  }

  function position(start, percent, duration) {
    if (percent >= FINISHED_PERCENT) return null;
    if (start > 0) return Math.floor(start);
    if (percent > 0 && duration > 0) return Math.floor((duration * percent) / 100);
    return null; // unknown: open without t= and let YouTube pick the position
  }

  function fromRenderer(v) {
    if (!v.videoId || v.navigationEndpoint?.reelWatchEndpoint) return null;
    const resume = (v.thumbnailOverlays || []).find((o) => o.thumbnailOverlayResumePlaybackRenderer);
    return {
      videoId: v.videoId,
      seconds: position(
        v.navigationEndpoint?.watchEndpoint?.startTimeSeconds,
        resume?.thumbnailOverlayResumePlaybackRenderer.percentDurationWatched || 0,
        seconds(v.lengthText?.simpleText),
      ),
    };
  }

  function fromLockup(v) {
    if (v.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO' || !v.contentId) return null;
    let percent = 0;
    let duration = 0;
    for (const o of v.contentImage?.thumbnailViewModel?.overlays || []) {
      const bottom = o.thumbnailBottomOverlayViewModel;
      percent = bottom?.progressBar?.thumbnailOverlayProgressBarViewModel?.startPercent || percent;
      for (const b of bottom?.badges || o.thumbnailOverlayBadgeViewModel?.thumbnailBadges || []) {
        duration = seconds(b.thumbnailBadgeViewModel?.text) || duration;
      }
    }
    const endpoint = v.rendererContext?.commandContext?.onTap?.innertubeCommand;
    return { videoId: v.contentId, seconds: position(endpoint?.watchEndpoint?.startTimeSeconds, percent, duration) };
  }

  // The first regular video of the history feed, newest first. Shorts shelves are skipped.
  async function latestFromHistory() {
    const data = await fetchPageData('/feed/history');
    for (const tab of data.contents?.twoColumnBrowseResultsRenderer?.tabs || []) {
      for (const section of tab.tabRenderer?.content?.sectionListRenderer?.contents || []) {
        for (const item of section.itemSectionRenderer?.contents || []) {
          const entry = (item.videoRenderer && fromRenderer(item.videoRenderer)) ||
            (item.lockupViewModel && fromLockup(item.lockupViewModel));
          if (entry) return entry;
        }
      }
    }
    return null;
  }

  async function listContains(listId, videoId) {
    const data = await fetchPageData('/watch?v=' + encodeURIComponent(videoId) + '&list=' + encodeURIComponent(listId));
    const items = data.contents?.twoColumnWatchNextResults?.playlist?.playlist?.contents || [];
    return items.some((item) => {
      const panel = item.playlistPanelVideoRenderer ||
        item.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
      return panel?.videoId === videoId || item.lockupViewModel?.contentId === videoId;
    });
  }

  // History does not record the list, so check this tab's list first, then Watch later.
  async function findList(videoId) {
    for (const listId of new Set([currentList(), 'WL'].filter(Boolean))) {
      try {
        if (await listContains(listId, videoId)) return listId;
      } catch (e) {
        log('list check failed', listId, e);
      }
    }
    return null;
  }

  // ---------- playback ----------

  let playTimer = 0;
  let needsGesture = false; // the browser refused to start the video without a click or key press

  function stopStarting() {
    clearInterval(playTimer);
    playTimer = 0;
  }

  function attemptPlay(video) {
    const started = video.play();
    if (!started) return;
    started.catch((e) => {
      if (e.name !== 'NotAllowedError') return;
      needsGesture = true;
      toast('Autoplay blocked: click or press any key to play', true);
    });
  }

  // YouTube may not be ready yet, or may pause the video again while loading,
  // so keep trying until it has stayed playing for a few seconds.
  function startPlayback() {
    stopStarting();
    let tries = 0;
    let steady = 0;
    playTimer = setInterval(() => {
      const video = mainVideo();
      if (video && !video.paused) {
        if (++steady >= PLAYING_TICKS) stopStarting();
        return;
      }
      steady = 0;
      // Tries in a background tab do not count: browsers can hold media until the tab is shown.
      if (document.visibilityState !== 'hidden' && ++tries > PLAY_TRIES) stopStarting();
      else if (video) attemptPlay(video);
    }, 1000);
  }

  // A click or key press ends the automatic attempts, so a manual pause is never undone.
  // If the browser blocked autoplay, this first click or key press starts the video.
  function onGesture(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || ['Shift', 'Control', 'Alt', 'Meta', 'Escape', 'Tab'].includes(e.key)) return;
    stopStarting();
    const target = e.target instanceof Element ? e.target : document.body;
    if (!needsGesture || target.closest('#ytr-switch, a, input, textarea, [contenteditable="true"]')) return;
    const video = mainVideo();
    if (!video || !video.paused) return;
    // Keep YouTube's own click and key handlers from pausing the video again.
    if (target.closest('#movie_player') || e.key === ' ' || e.key === 'k') {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    needsGesture = false;
    if (note) note.style.display = 'none';
    attemptPlay(video);
  }

  // ---------- sync ----------

  let busy = false;
  let generation = 0; // switching off cancels a running sync

  // While the history is being read, playback is held: a restored old video that starts playing
  // would be written to the history again and replace the entry we are looking for.
  function holdPlayback() {
    document.querySelectorAll('video').forEach((v) => { if (!v.paused) v.pause(); });
  }

  async function withRetries(fn, run) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (attempt >= RETRIES || run !== generation) throw e;
        log('retrying', e);
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  async function sync(reason) {
    if (busy) return;
    busy = true;
    const run = ++generation;
    stopStarting();
    let navigating = false;
    log('sync:', reason);
    toast('Reading watch history…');
    holdPlayback();
    try {
      const latest = await withRetries(latestFromHistory, run);
      if (run !== generation) return;
      if (!latest) {
        toast('No video in the watch history (signed in? history on?)');
        return;
      }
      const video = mainVideo();
      // On a loaded page the player may not be ready, so only wake/click seek in place.
      if (reason !== 'load' && video && latest.videoId === currentVideoId()) {
        if (latest.seconds !== null && Math.abs(video.currentTime - latest.seconds) > SAME_POSITION_S) {
          video.currentTime = latest.seconds;
        }
        toast('Already on the latest video');
        return;
      }
      const listId = await findList(latest.videoId);
      if (run !== generation) return;
      const url = '/watch?v=' + encodeURIComponent(latest.videoId) +
        (listId ? '&list=' + encodeURIComponent(listId) : '') +
        (latest.seconds ? '&t=' + latest.seconds + 's' : '');
      log('opening', url);
      store.set(ARRIVE_KEY, url);
      navigating = true;
      location.replace(url);
    } catch (e) {
      log('sync failed', e);
      if (run === generation) toast('Could not read the watch history');
    } finally {
      if (run === generation && !navigating) {
        busy = false;
        startPlayback();
      }
    }
  }

  // ---------- switch ----------

  let button = null;
  let note = null;
  let noteTimer = 0;

  function toast(text, sticky) {
    log(text);
    if (!note) return;
    note.textContent = text;
    note.style.display = 'block';
    clearTimeout(noteTimer);
    if (!sticky) noteTimer = setTimeout(() => { note.style.display = 'none'; }, 5000);
  }

  function paint() {
    if (!button) return;
    const on = isOn();
    button.setAttribute('aria-checked', String(on));
    button.textContent = 'Resume: ' + (on ? 'ON' : 'OFF');
    button.style.background = on ? '#c00' : 'rgba(40,40,40,.85)';
  }

  function toggle() {
    if (isOn()) {
      store.remove(ON_KEY);
      generation++;
      stopStarting();
      needsGesture = false;
      busy = false;
      paint();
      toast('Auto resume off');
      return;
    }
    store.set(ON_KEY, '1');
    remember();
    paint();
    const video = mainVideo();
    // A playing video is what the user wants to keep: only arm the switch.
    if (currentVideoId() && video && !video.paused) toast('Auto resume on');
    else sync('click');
  }

  // The switch sits in the top bar as a normal flex item, not a floating element,
  // so it cannot cover buttons that other userscripts float over the page.
  function mount() {
    const bar = document.querySelector('ytd-masthead #end');
    if (!bar || !document.body) return;
    if (!button) {
      button = document.createElement('button');
      button.id = 'ytr-switch';
      button.type = 'button';
      button.title = 'Auto resume from watch history after reload, restore or wake (this tab)';
      button.setAttribute('role', 'switch');
      button.style.cssText = 'flex:none;white-space:nowrap;margin-right:8px;padding:6px 12px;border:0;' +
        'border-radius:16px;cursor:pointer;color:#fff;font:500 12px Roboto,Arial,sans-serif;';
      button.addEventListener('click', toggle);
      note = document.createElement('div');
      note.style.cssText = 'position:fixed;top:64px;right:16px;z-index:2147483000;padding:6px 10px;border-radius:6px;' +
        'background:rgba(0,0,0,.85);color:#fff;font:500 12px Roboto,Arial,sans-serif;pointer-events:none;display:none;';
      document.body.append(note);
      paint();
    }
    if (button.parentNode !== bar) bar.prepend(button);
  }

  // ---------- triggers ----------

  let lastTick = Date.now();

  function check() {
    const now = Date.now();
    const woke = now - lastTick > WAKE_GAP_MS;
    lastTick = now;
    mount();
    if (woke && isOn() && pageKey()) sync('wake');
    else if (!busy) remember();
  }

  // Media events do not bubble, so listen in the capture phase. They also detect a wake before the next tick.
  ['play', 'playing', 'timeupdate'].forEach((type) => document.addEventListener(type, (e) => {
    if (!(e.target instanceof HTMLMediaElement)) return;
    check();
    if (busy) e.target.pause();
    else if (type === 'playing') needsGesture = false;
  }, true));

  window.addEventListener('click', onGesture, true);
  window.addEventListener('keydown', onGesture, true);

  const arrive = store.get(ARRIVE_KEY);
  store.remove(ARRIVE_KEY);
  const arrived = arrive && new URL(arrive, location.origin).searchParams.get('v') === currentVideoId();
  const restored = pageKey() !== null && store.get(LAST_KEY) === pageKey();

  if (arrived) {
    startPlayback();
  } else if (isOn() && restored) {
    sync('load');
  }
  remember();

  setInterval(check, TICK_MS);
  document.addEventListener('DOMContentLoaded', () => { mount(); if (busy) toast('Reading watch history…'); });
  window.addEventListener('yt-navigate-finish', check);
  mount();
})();
