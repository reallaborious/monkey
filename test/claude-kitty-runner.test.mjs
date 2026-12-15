import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT, readScript, parseMeta } from '../scripts/lib.mjs';

const SOURCE = readScript('claude-kitty-runner.user.js');
const META = parseMeta(SOURCE);
const TOKEN = 'x'.repeat(64);

function setup({ command = 'echo hello', python = 'print("no button")', postDelay = 0, result = {}, transientGetFailures = 0, failPost = false } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body>'
      + '<main><pre data-language="bash"><code></code></pre>'
      + '<pre data-language="python"><code>' + python + '</code></pre>'
      + '<div data-cds="ChatComposerEditor"><div data-testid="chat-input" contenteditable="true"><p>Existing draft</p></div></div>'
      + '<button id="send" type="button">Send</button></main>'
      + '</body></html>',
    { url: 'https://claude.ai/chat/test-chat', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const { window } = dom;
  window.document.querySelector('pre[data-language="bash"] code').textContent = command;
  window.HTMLElement.prototype.getClientRects = function getClientRects() { return { length: 1 }; };

  const storage = new Map([
    ['claude-kitty-runner:token', TOKEN],
    ['claude-kitty-runner:bridge-url', 'http://127.0.0.1:8765'],
  ]);
  const requests = [];
  let runCount = 0;
  let getFailureCount = 0;
  let sendClicks = 0;
  window.document.getElementById('send').addEventListener('click', () => { sendClicks++; });
  window.GM_getValue = (key, fallback) => storage.has(key) ? storage.get(key) : fallback;
  window.GM_setValue = (key, value) => storage.set(key, value);
  window.GM_registerMenuCommand = () => 1;
  window.GM_addStyle = () => {};
  window.GM_xmlhttpRequest = (options) => {
    requests.push(options);
    const deliver = () => {
      if (options.method === 'POST' && options.url.endsWith('/api/run')) {
        runCount++;
        if (failPost) {
          options.onerror({ error: 'connection reset' });
          return;
        }
        options.onload({ status: 202, responseText: JSON.stringify({ job_id: '00000000-0000-4000-8000-000000000001', status: 'dispatching' }) });
      } else if (options.method === 'POST' && options.url.endsWith('/ack')) {
        options.onload({ status: 200, responseText: JSON.stringify({ ok: true, acknowledged: true }) });
      } else {
        if (options.method === 'GET' && getFailureCount < transientGetFailures) {
          getFailureCount++;
          options.onerror({ error: 'connection reset' });
          return;
        }
        options.onload({
          status: 200,
          responseText: JSON.stringify({
            job_id: '00000000-0000-4000-8000-000000000001',
            status: 'completed',
            output: 'Linux test-host 6.1.0',
            exit_code: 0,
            ...result,
          }),
        });
      }
    };
    if (options.method === 'POST' && postDelay) window.setTimeout(deliver, postDelay);
    else window.setTimeout(deliver, 0);
    return { abort() {} };
  };

  window.eval(SOURCE);
  const button = window.document.querySelector('[data-claude-kitty-runner]');
  return {
    dom, window, button, requests, storage,
    runCount: () => runCount,
    getFailureCount: () => getFailureCount,
    sendClicks: () => sendClicks,
  };
}

const wait = (window, ms = 40) => new Promise((resolve) => window.setTimeout(resolve, ms));

test('metadata uses the shared Claude icon, scoped match, and required grants', () => {
  assert.equal(META.name[0], `Claude: Kitty Runner ${META.version[0]}`);
  assert.deepEqual(META.match, ['https://claude.ai/*']);
  assert.ok(META.grant.includes('GM_xmlhttpRequest'));
  assert.ok(META.grant.includes('GM_getValue'));
  assert.ok(META.grant.includes('GM_setValue'));
  assert.ok(META.grant.includes('GM_registerMenuCommand'));
  assert.ok(META.connect.includes('127.0.0.1'));
  assert.ok(!SOURCE.includes('clickSend'));
});

test('adds Run in Kitty to shell blocks but not to other languages', () => {
  const fixture = setup();
  assert.ok(fixture.button);
  assert.equal(fixture.button.textContent, 'Run in Kitty');
  assert.equal(fixture.window.document.querySelectorAll('[data-claude-kitty-runner]').length, 1);
  fixture.dom.window.close();
});

test('uses the latest streamed code text when the button is clicked', async () => {
  const fixture = setup({ command: 'echo initial fragment' });
  const code = fixture.window.document.querySelector('pre[data-language="bash"] code');
  const streamedCommand = 'echo completed command; printf "%s\\n" "latest text"';
  code.textContent = streamedCommand;
  fixture.button.click();
  await wait(fixture.window, 80);

  const post = fixture.requests.find((request) => request.method === 'POST' && request.url.endsWith('/api/run'));
  assert.ok(post);
  assert.equal(JSON.parse(post.data).command, streamedCommand);
  assert.equal(fixture.runCount(), 1);
  fixture.dom.window.close();
});

test('installer systemd-quotes custom XDG config paths with spaces and metacharacters', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'claude-kitty-runner-install-'));
  const home = join(tempRoot, 'home directory with spaces');
  const configRoot = join(tempRoot, 'xdg space & pipe|back\\slash "quoted" $dollar %percent');
  const fakeBin = join(tempRoot, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'systemctl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  try {
    execFileSync('bash', [join(ROOT, 'claude-kitty-runner/install.sh')], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: configRoot,
        PATH: fakeBin + delimiter + process.env.PATH,
      },
      stdio: 'pipe',
    });
    const unitPath = join(configRoot, 'systemd', 'user', 'claude-kitty-bridge.service');
    const unit = readFileSync(unitPath, 'utf8');
    const expectedConfig = join(configRoot, 'claude-kitty-runner', 'config.json');
    const systemdQuotedConfig = expectedConfig
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\\"')
      .replace(/\$/g, '$$$$')
      .replace(/%/g, '%%');
    assert.ok(unit.includes('"%h/.local/lib/claude-kitty-runner/bridge.py" --config "' + systemdQuotedConfig + '" --serve'), unit);
    try {
      execFileSync('systemd-analyze', ['verify', unitPath], { stdio: 'pipe' });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('one click sends the exact code and appends output without replacing the existing draft or clicking Send', async () => {
  const command = 'printf "%s\\n" "hello";\nprintf "%s\\n" "world"';
  const fixture = setup({ command });
  fixture.button.click();
  fixture.button.click();
  await wait(fixture.window, 80);

  const post = fixture.requests.find((request) => request.method === 'POST');
  assert.ok(post);
  assert.equal(JSON.parse(post.data).command, command);
  assert.equal(fixture.runCount(), 1);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /Existing draft/);
  assert.match(composer.textContent, /--- Kitty command output ---/);
  assert.match(composer.textContent, /\$ printf "%s\\n" "hello";/);
  assert.match(composer.textContent, /Linux test-host 6\.1\.0/);
  assert.match(composer.textContent, /Exit code: 0/);
  assert.equal(fixture.sendClicks(), 0);
  fixture.dom.window.close();
});

test('inserts nonzero exit status and empty output explicitly', async () => {
  const fixture = setup({ result: { output: '', exit_code: 17 } });
  fixture.button.click();
  await wait(fixture.window, 80);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /\(no output\)/);
  assert.match(composer.textContent, /Exit code: 17/);
  fixture.dom.window.close();
});

test('uses a remounted composer when the command finishes', async () => {
  const fixture = setup({ postDelay: 25 });
  fixture.button.click();
  const editor = fixture.window.document.querySelector('[data-cds="ChatComposerEditor"]');
  fixture.window.setTimeout(() => {
    const replacement = fixture.window.document.createElement('div');
    replacement.setAttribute('data-cds', 'ChatComposerEditor');
    replacement.innerHTML = '<div data-testid="chat-input" contenteditable="true"><p>Remounted draft</p></div>';
    editor.replaceWith(replacement);
  }, 8);
  await wait(fixture.window, 100);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /Remounted draft/);
  assert.match(composer.textContent, /Linux test-host/);
  fixture.dom.window.close();
});

test('does not insert output into a different chat after SPA navigation', async () => {
  const fixture = setup({ postDelay: 25 });
  fixture.button.click();
  fixture.window.setTimeout(() => {
    fixture.window.history.pushState({}, '', '/chat/another-chat');
  }, 8);
  await wait(fixture.window, 100);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.equal(composer.textContent, 'Existing draft');
  assert.match(fixture.button.textContent, /chat changed/i);
  fixture.dom.window.close();
});

test('adds buttons to shell blocks rendered after initial page load', async () => {
  const fixture = setup();
  const pre = fixture.window.document.createElement('pre');
  pre.dataset.language = 'zsh';
  pre.innerHTML = '<code>uname -a</code>';
  fixture.window.document.querySelector('main').appendChild(pre);
  await wait(fixture.window, 40);
  assert.ok(pre.nextElementSibling?.hasAttribute('data-claude-kitty-runner'));
  fixture.dom.window.close();
});

test('reconnects after temporary bridge failure without resubmitting the command', async () => {
  const fixture = setup({ transientGetFailures: 2 });
  fixture.button.click();
  await wait(fixture.window, 2400);
  assert.equal(fixture.runCount(), 1);
  assert.equal(fixture.getFailureCount(), 2);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /Linux test-host/);
  assert.equal(fixture.sendClicks(), 0);
  fixture.dom.window.close();
});

test('keeps the button disabled when the POST response is lost after possible dispatch', async () => {
  const fixture = setup({ failPost: true });
  fixture.button.click();
  await wait(fixture.window, 60);
  assert.equal(fixture.runCount(), 1);
  assert.equal(fixture.button.disabled, true);
  fixture.button.click();
  await wait(fixture.window, 40);
  assert.equal(fixture.runCount(), 1);
  fixture.dom.window.close();
});

test('adds buttons to unlabelled blocks and other shell labels', async () => {
  const fixture = setup();
  const main = fixture.window.document.querySelector('main');
  const blocks = ['<pre><code>ls</code></pre>', '<pre><code class="language-fish">ls</code></pre>', '<pre data-language="console"><code>$ ls</code></pre>'].map((html) => {
    const holder = fixture.window.document.createElement('div');
    holder.innerHTML = html;
    main.appendChild(holder);
    return holder.firstElementChild;
  });
  await wait(fixture.window, 40);
  for (const pre of blocks) assert.ok(pre.nextElementSibling?.hasAttribute('data-claude-kitty-runner'), pre.outerHTML);
  fixture.dom.window.close();
});

test('sends only the prompt lines of a shell transcript', async () => {
  const fixture = setup();
  const pre = fixture.window.document.querySelector('pre[data-language="bash"]');
  pre.dataset.language = 'console';
  pre.querySelector('code').textContent = '$ echo a \\\n  b\na b\n$ pwd\n/tmp';
  fixture.button.click();
  await wait(fixture.window, 80);
  const post = fixture.requests.find((request) => request.method === 'POST' && request.url.endsWith('/api/run'));
  assert.equal(JSON.parse(post.data).command, 'echo a \\\n  b\npwd');
  fixture.dom.window.close();
});
