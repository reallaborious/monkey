import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const SCRIPT = 'youtube-resume-playback.user.js';

const page = (data) => '<script>var ytInitialData = ' + JSON.stringify(data) + ';</script>';

const history = (items) => page({
  contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: {
    contents: [{ itemSectionRenderer: { contents: items } }],
  } } } }] } },
});

const panel = (ids) => page({
  contents: { twoColumnWatchNextResults: { playlist: { playlist: {
    contents: ids.map((videoId) => ({ playlistPanelVideoRenderer: { videoId } })),
  } } } },
});

const lockup = (id, start, percent) => ({ lockupViewModel: {
  contentId: id,
  contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
  contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: {
    progressBar: { thumbnailOverlayProgressBarViewModel: { startPercent: percent } },
    badges: [{ thumbnailBadgeViewModel: { text: '10:00' } }],
  } }] } },
  rendererContext: { commandContext: { onTap: { innertubeCommand: { watchEndpoint: { startTimeSeconds: start } } } } },
} });

// Runs the script on `url` with the given per-tab storage; returns the URL it decided to open.
async function run(url, stored, routes) {
  const dom = new JSDOM('<!doctype html><body><ytd-masthead><div id="end"><div id="buttons"></div></div></ytd-masthead></body>', {
    url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  for (const [k, v] of Object.entries(stored)) window.sessionStorage.setItem(k, v);
  const requests = [];
  window.fetch = async (path) => {
    requests.push(path);
    return { ok: true, status: 200, text: async () => routes(path) };
  };
  window.eval(readScript(SCRIPT));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const target = window.sessionStorage.getItem('ytr:arrive');
  return { dom, window, requests, target };
}

const restored = { 'ytr:on': '1', 'ytr:last': 'watch:OLD' };

test('restored tab opens the latest history video inside Watch later', async () => {
  const t = await run('https://www.youtube.com/watch?v=OLD', restored, (path) =>
    path === '/feed/history' ? history([{ reelShelfRenderer: {} }, lockup('NEW', 125, 20)]) : panel(['NEW']));
  assert.equal(t.target, '/watch?v=NEW&list=WL&t=125s');
  t.dom.window.close();
});

test("this tab's list is preferred and position falls back to the progress bar", async () => {
  const t = await run('https://www.youtube.com/watch?v=OLD&list=PL1', restored, (path) =>
    path === '/feed/history' ? history([lockup('NEW', 0, 50)]) : panel(['NEW']));
  assert.equal(t.target, '/watch?v=NEW&list=PL1&t=300s');
  t.dom.window.close();
});

test('videoRenderer entry that is in no list opens without one', async () => {
  const video = { videoRenderer: {
    videoId: 'NEW',
    lengthText: { simpleText: '1:00:00' },
    navigationEndpoint: { watchEndpoint: { startTimeSeconds: 42 } },
  } };
  const t = await run('https://www.youtube.com/watch?v=OLD', restored, (path) =>
    path === '/feed/history' ? history([video]) : panel(['OTHER']));
  assert.equal(t.target, '/watch?v=NEW&t=42s');
  t.dom.window.close();
});

test('nothing happens when the switch is off or the URL is new in this tab', async () => {
  const none = () => history([]);
  for (const stored of [{ 'ytr:last': 'watch:OLD' }, { 'ytr:on': '1', 'ytr:last': 'watch:OTHER' }]) {
    const t = await run('https://www.youtube.com/watch?v=OLD', stored, none);
    assert.deepEqual(t.requests, []);
    t.dom.window.close();
  }
});

test('arriving on the URL the script opened does not sync again', async () => {
  const t = await run('https://www.youtube.com/watch?v=OLD', { ...restored, 'ytr:arrive': '/watch?v=OLD&t=5s' },
    () => history([]));
  assert.deepEqual(t.requests, []);
  t.dom.window.close();
});

test('the switch turns on per tab and syncs from the home page', async () => {
  const t = await run('https://www.youtube.com/', {}, (path) =>
    path === '/feed/history' ? history([lockup('NEW', 30, 5)]) : panel([]));
  const button = t.window.document.getElementById('ytr-switch');
  assert.equal(button.getAttribute('aria-checked'), 'false');
  assert.equal(button.parentElement.id, 'end');
  assert.equal(button.style.position, '');
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(button.getAttribute('aria-checked'), 'true');
  assert.equal(t.window.sessionStorage.getItem('ytr:arrive'), '/watch?v=NEW&t=30s');
  t.dom.window.close();
});

test('blocked autoplay is retried and the first click starts the video', async () => {
  const dom = new JSDOM('<!doctype html><body><video class="html5-main-video"></video></body>', {
    url: 'https://www.youtube.com/watch?v=NEW', runScripts: 'outside-only', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  window.sessionStorage.setItem('ytr:on', '1');
  window.sessionStorage.setItem('ytr:arrive', '/watch?v=NEW&t=5s');
  let allowed = false;
  let playing = false;
  let calls = 0;
  const proto = window.HTMLMediaElement.prototype;
  Object.defineProperty(proto, 'paused', { configurable: true, get: () => !playing });
  proto.play = () => {
    calls++;
    if (!allowed) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    playing = true;
    return Promise.resolve();
  };
  window.eval(readScript(SCRIPT));
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.ok(calls >= 2, 'retried');
  assert.equal(playing, false);
  allowed = true;
  window.document.body.click();
  assert.equal(playing, true);
  window.close();
});
