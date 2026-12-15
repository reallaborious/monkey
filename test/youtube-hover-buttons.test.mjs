import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const SCRIPT = 'youtube-hover-buttons.user.js';

function fixture() {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body>' +
      '<ytd-video-renderer id="video-card">' +
        '<a href="/watch?v=video-123">Video</a>' +
        '<ytd-thumbnail id="thumbnail"></ytd-thumbnail>' +
      '</ytd-video-renderer>' +
    '</body></html>',
    {
      url: 'https://www.youtube.com/',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    },
  );
  const { window } = dom;
  const storage = new Map();
  const commands = new Map();
  const requests = [];
  let promptValue = 'https://www.youtube.com/playlist?list=PL-target';

  window.unsafeWindow = window;
  window.GM_getValue = (key, fallback) => storage.has(key) ? storage.get(key) : fallback;
  window.GM_setValue = (key, value) => storage.set(key, value);
  window.GM_registerMenuCommand = (label, callback) => commands.set(label, callback);
  window.prompt = () => promptValue;
  window.alert = () => {};
  window.TextEncoder = TextEncoder;
  Object.defineProperty(window, 'crypto', {
    configurable: true,
    value: { subtle: { digest: async () => new Uint8Array(20).buffer } },
  });
  window.ytcfg = {
    get(key) {
      return {
        INNERTUBE_CONTEXT: { client: { clientVersion: 'test-version' } },
        INNERTUBE_CONTEXT_CLIENT_NAME: 1,
        INNERTUBE_CONTEXT_CLIENT_VERSION: 'test-version',
        SESSION_INDEX: 0,
      }[key];
    },
  };
  window.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'STATUS_SUCCEEDED',
        playlistEditResults: [{ playlistEditVideoAddedResultData: { videoId: 'video-123' } }],
      }),
    };
  };
  window.document.cookie = 'SAPISID=test-session; path=/';

  // The script re-scans from a MutationObserver (via requestAnimationFrame) and a setInterval. window.close() empties
  // the body, which queues one more observer callback after the test ends; its rAF would then run on the closed window
  // and jsdom would throw while reporting the error. The initial scan() at load is synchronous and is all the tests need.
  window.requestAnimationFrame = () => 0;
  window.setInterval = () => 0;

  window.eval(readScript(SCRIPT));
  return {
    dom,
    window,
    storage,
    commands,
    requests,
    setPromptValue(value) { promptValue = value; },
  };
}

test('YouTube Hover Buttons registers a playlist configuration menu command', () => {
  const t = fixture();
  try {
    assert.equal(typeof t.commands.get('Configure custom playlist'), 'function');
    assert.ok(t.window.document.querySelector('.ytw-row.custom .ytw-btn'));
  } finally {
    t.dom.window.close();
  }
});

test('custom playlist configuration saves a validated YouTube playlist URL', () => {
  const t = fixture();
  try {
    t.commands.get('Configure custom playlist')();
    assert.equal(t.storage.get('youtube-hover-buttons:custom-playlist'), 'https://www.youtube.com/playlist?list=PL-target');
  } finally {
    t.dom.window.close();
  }
});

test('custom hover button adds the card video to the configured playlist', async () => {
  const t = fixture();
  try {
    t.commands.get('Configure custom playlist')();
    const button = t.window.document.querySelector('.ytw-row.custom .ytw-btn');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0].url, '/youtubei/v1/browse/edit_playlist?prettyPrint=false');
    const body = JSON.parse(t.requests[0].options.body);
    assert.equal(body.playlistId, 'PL-target');
    assert.deepEqual(body.actions, [{ action: 'ACTION_ADD_VIDEO', addedVideoId: 'video-123' }]);
    assert.equal(button.dataset.state, 'success');
  } finally {
    t.dom.window.close();
  }
});
test('custom hover button reports an error when YouTube does not confirm the added video', async () => {
  const t = fixture();
  try {
    t.commands.get('Configure custom playlist')();
    t.window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'STATUS_SUCCEEDED', playlistEditResults: [] }),
    });
    const button = t.window.document.querySelector('.ytw-row.custom .ytw-btn');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(button.dataset.state, 'error');
    assert.match(button.title, /did not confirm/);
  } finally {
    t.dom.window.close();
  }
});
