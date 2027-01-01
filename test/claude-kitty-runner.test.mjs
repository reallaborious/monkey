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

function setup({ chatGPT = false, chatPath = '/c/test-chat', command = 'echo hello', python = 'print("no button")', postDelay = 0, result = {}, transientGetFailures = 0, failPost = false, targets = [], stored = {}, runError = null } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body>'
      + '<main><pre data-language="bash"><code></code></pre>'
      + '<pre data-language="python"><code>' + python + '</code></pre>'
      + '<div data-cds="ChatComposerEditor"><div data-testid="chat-input" contenteditable="true"><p>Existing draft</p></div></div>'
      + '<button id="send" type="button">Send</button></main>'
      + '</body></html>',
    { url: chatGPT ? `https://chatgpt.com${chatPath}` : 'https://claude.ai/chat/test-chat', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const { window } = dom;
  window.document.querySelector('pre[data-language="bash"] code').textContent = command;
  window.HTMLElement.prototype.getClientRects = function getClientRects() { return { length: 1 }; };

  // jsdom creates only untrusted clicks. Capture the listener to exercise the trusted path.
  const listeners = new WeakMap();
  const addListener = window.HTMLButtonElement.prototype.addEventListener;
  window.HTMLButtonElement.prototype.addEventListener = function (type, listener, options) {
    if (type === 'click') listeners.set(this, listener);
    return addListener.call(this, type, listener, options);
  };
  // The tab list lives in a closed shadow root; keep a handle on it.
  const shadows = new WeakMap();
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) {
    const root = attachShadow.call(this, options);
    shadows.set(this, root);
    return root;
  };
  if (chatGPT) {
    const { document } = window;
    const reply = document.createElement('article');
    reply.dataset.messageAuthorRole = 'assistant';
    document.querySelector('main').prepend(reply);
    reply.append(...document.querySelectorAll('pre'));
    const editor = document.querySelector('[data-testid="chat-input"]');
    editor.parentElement.removeAttribute('data-cds');
    editor.removeAttribute('data-testid');
    editor.id = 'prompt-textarea';
    editor.className = 'ProseMirror';
  }

  const storage = new Map([
    ['claude-kitty-runner:token', TOKEN],
    ['claude-kitty-runner:bridge-url', 'http://127.0.0.1:18765'],
    ...Object.entries(stored),
  ]);
  const bridge = { targets, runError };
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
      if (options.url.endsWith('/api/targets')) {
        options.onload({ status: 200, responseText: JSON.stringify({ targets: bridge.targets }) });
      } else if (options.method === 'POST' && options.url.endsWith('/api/run')) {
        runCount++;
        if (bridge.runError) {
          options.onload({ status: 409, responseText: JSON.stringify({ error: bridge.runError, message: 'refused: ' + bridge.runError }) });
          return;
        }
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
            output: 'h$ uname\nLinux test-host 6.1.0',
            exit_code: null,
            note: '',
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
    dom, window, button, requests, storage, bridge,
    userClick: (target = button) => listeners.get(target)({ isTrusted: true }),
    host: (target = button) => target.nextElementSibling,
    select: (target = button) => shadows.get(target.nextElementSibling).querySelector('select'),
    choose(value, target = button) {
      const select = shadows.get(target.nextElementSibling).querySelector('select');
      select.value = value;
      select.dispatchEvent(new window.Event('change'));
    },
    posted: () => requests.filter((request) => request.method === 'POST' && request.url.endsWith('/api/run'))
      .map((request) => JSON.parse(request.data)),
    runCount: () => runCount,
    getFailureCount: () => getFailureCount,
    sendClicks: () => sendClicks,
  };
}

const wait = (window, ms = 40) => new Promise((resolve) => window.setTimeout(resolve, ms));

test('metadata uses the shared Claude icon, scoped match, and required grants', () => {
  assert.equal(META.name[0], `Claude: Kitty Runner ${META.version[0]}`);
  assert.deepEqual(META.match, ['https://claude.ai/*', 'https://chatgpt.com/*']);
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
  fixture.userClick();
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
  fixture.userClick();
  fixture.userClick();
  await wait(fixture.window, 80);

  const post = fixture.requests.find((request) => request.method === 'POST' && request.url.endsWith('/api/run'));
  assert.ok(post);
  assert.equal(JSON.parse(post.data).command, command);
  assert.equal(fixture.runCount(), 1);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /Existing draft/);
  assert.match(composer.textContent, /--- Kitty command output ---/);
  assert.match(composer.textContent, /--- Kitty command output ---\nh\$ uname\n/);
  assert.match(composer.textContent, /Linux test-host 6\.1\.0/);
  assert.doesNotMatch(composer.textContent, /Exit code/);
  assert.equal(fixture.sendClicks(), 0);
  fixture.dom.window.close();
});

test('inserts empty output and the bridge note explicitly', async () => {
  const fixture = setup({ result: { output: '', note: 'Still running or waiting for input when this was captured.' } });
  fixture.userClick();
  await wait(fixture.window, 80);
  const composer = fixture.window.document.querySelector('[data-testid="chat-input"]');
  assert.match(composer.textContent, /\(no output\)\n\[Still running/);
  fixture.dom.window.close();
});

test('uses a remounted composer when the command finishes', async () => {
  const fixture = setup({ postDelay: 25 });
  fixture.userClick();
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
  fixture.userClick();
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
  fixture.userClick();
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
  fixture.userClick();
  await wait(fixture.window, 60);
  assert.equal(fixture.runCount(), 1);
  assert.equal(fixture.button.disabled, true);
  fixture.userClick();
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
  fixture.userClick();
  await wait(fixture.window, 80);
  const post = fixture.requests.find((request) => request.method === 'POST' && request.url.endsWith('/api/run'));
  assert.equal(JSON.parse(post.data).command, 'echo a \\\n  b\npwd');
  fixture.dom.window.close();
});

test('ChatGPT requires a user click and appends the latest code and result to the draft once', async (t) => {
  const fixture = setup({ chatGPT: true });
  const { window, button, requests, userClick } = fixture;
  t.after(() => window.close());
  const { document } = window;
  button.click();
  assert.equal(fixture.runCount(), 0);
  const pre = document.querySelector('pre');
  pre.removeAttribute('data-language');
  pre.innerHTML = '<div>Bash<button>Copy code</button></div><code class="language-bash">echo <span>one</span>\necho two</code>';
  userClick();
  userClick();
  await wait(window, 80);
  assert.equal(fixture.runCount(), 1);
  assert.equal(fixture.posted()[0].command, 'echo one\necho two');
  assert.match(document.querySelector('#prompt-textarea').textContent, /^Existing draft\n\n--- Kitty command output ---[\s\S]*Linux test-host/);
  assert.equal(requests.filter((request) => request.url.endsWith('/ack')).length, 1);
  assert.equal(fixture.sendClicks(), 0);
});

test('ChatGPT preserves CodeMirror lines and skips incomplete editors, user turns and drafts', async (t) => {
  const { window, userClick, posted } = setup({ chatGPT: true });
  t.after(() => window.close());
  const { document } = window;
  document.querySelector('article').outerHTML = `
    <article data-chatgpt-search-unit-key="1:a">
      <div data-code-block="true">
        <button>Copy</button>
        <pre><div class="cm-editor"><div class="cm-content" data-language="shell">
          <div class="cm-line"><span>echo</span> hello</div>
          <div class="cm-line"><br></div>
          <div class="cm-line">  pwd</div>
        </div></div></pre>
      </div>
      <div class="cm-editor"><div class="cm-content" data-language="bash">
        <div class="cm-line">partial</div><div class="cm-gap"></div>
      </div></div>
      <div class="cm-editor"><div class="cm-content" data-language="bash">
        <div class="cm-line">partial<div contenteditable="false" style="width:40000px"></div></div>
      </div></div>
      <pre><code class="language-python">import os</code></pre>
      <pre><div data-language="python"><code>import os</code></div></pre>
      <pre><button>Copy</button></pre>
      <form><pre><code>draft</code></pre></form>
    </article>
    <article data-message-author-role="user"><pre><code>user</code></pre></article>`;
  await wait(window);
  const buttons = document.querySelectorAll('[data-claude-kitty-runner]');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].previousElementSibling.dataset.codeBlock, 'true');
  userClick(buttons[0]);
  await wait(window, 80);
  assert.equal(posted()[0].command, 'echo hello\n\n  pwd');
  document.querySelector('.cm-content').dataset.language = 'python';
  await wait(window);
  assert.equal(document.querySelector('[data-claude-kitty-runner]'), null);
});

test('ChatGPT recognizes current assistant turn keys and rescans when the reply completes or its role changes', async (t) => {
  const fixture = setup({ chatGPT: true });
  const { window } = fixture;
  t.after(() => window.close());
  const { document } = window;
  const shell = '<pre><code class="language-bash"># kitty-runner-render-check</code></pre>';
  document.querySelector('article').outerHTML = `
    <section data-talvt-turn-state="streaming">
      <div id="current-assistant">${shell}</div>
    </section>
    <div id="content-search-assistant" data-content-search-unit-key="turn-1:assistant">
      ${shell}
      <div id="ordinary-user" data-chatgpt-search-unit-key="turn-1:user">${shell}</div>
    </div>
    <div id="format-only" data-markdown-text-style="assistant-message">${shell}</div>`;

  const turn = document.querySelector('#current-assistant');
  const hasButton = (selector) => !!document.querySelector(selector + ' > [data-claude-kitty-runner]');
  await wait(window);
  assert.ok(hasButton('#content-search-assistant'));
  assert.ok(!hasButton('#ordinary-user'));
  assert.ok(!hasButton('#format-only'));
  assert.ok(!hasButton('#current-assistant'));

  turn.setAttribute('data-chatgpt-search-unit-key', 'turn-2:assistant');
  await wait(window);
  assert.ok(!hasButton('#current-assistant'));

  turn.parentElement.setAttribute('data-talvt-turn-state', 'complete');
  await wait(window);
  assert.ok(hasButton('#current-assistant'));

  turn.setAttribute('data-chatgpt-search-unit-key', 'turn-2:user');
  await wait(window);
  assert.ok(!hasButton('#current-assistant'));

  turn.setAttribute('data-chatgpt-search-unit-key', 'turn-2:assistant');
  await wait(window);
  assert.ok(hasButton('#current-assistant'));
  assert.deepEqual(fixture.posted(), []);
});

test('Dot uses completed code in assistant rows on the Dot route', async (t) => {
  const fixture = setup({ chatGPT: true, chatPath: '/dots/test-chat' });
  const { window } = fixture;
  t.after(() => window.close());
  const { document } = window;
  const shell = '<pre><code class="language-bash"># kitty-runner-render-check</code></pre>';
  document.querySelector('article').outerHTML = `
    <div class="message-list">
      <article id="dot-reply" class="message-row" data-dot-message="true" data-is-streaming="true">
        <div class="message-bubble" data-markdown-text-style="assistant-message">${shell}</div>
        <pre><code class="language-python"># not a shell block</code></pre>
        <div class="cm-editor"><div class="cm-content" data-language="bash">
          <div class="cm-line"># partial</div><div class="cm-gap"></div>
        </div></div>
      </article>
      <article id="dot-user" class="message-row self" data-dot-message="true">
        <div class="message-bubble" data-markdown-text-style="assistant-message">${shell}</div>
      </article>
      <article id="unclassified" class="message-row">${shell}</article>
    </div>
    <article class="message-row" data-dot-message="true">${shell}</article>
    <div data-dot-composer contenteditable="true">${shell}</div>`;

  const buttons = () => document.querySelectorAll('[data-claude-kitty-runner]');
  await wait(window);
  assert.equal(buttons().length, 0);

  document.querySelector('#dot-reply').removeAttribute('data-is-streaming');
  await wait(window);
  assert.equal(buttons().length, 1);
  assert.ok(buttons()[0].closest('#dot-reply .message-bubble'));

  document.querySelector('#unclassified').setAttribute('data-dot-message', 'true');
  await wait(window);
  assert.equal(buttons().length, 2);
  assert.ok(buttons()[1].closest('#unclassified'));

  document.querySelector('#unclassified').classList.add('self');
  await wait(window);
  assert.equal(buttons().length, 1);

  window.history.pushState({}, '', '/c/test-chat');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  await wait(window);
  assert.equal(buttons().length, 0);
  assert.deepEqual(fixture.posted(), []);
});

test('ChatGPT uses the remounted textarea and preserves line breaks in structured code', async (t) => {
  const { window, userClick, posted } = setup({ chatGPT: true });
  t.after(() => window.close());
  const { document } = window;
  document.querySelector('article').innerHTML = '<div data-markdown-copy="code-block"><div data-code-block-source="true">pwd<br>ls</div></div>';
  await wait(window);
  userClick(document.querySelector('[data-claude-kitty-runner]'));
  document.querySelector('#prompt-textarea').outerHTML = '<textarea name="prompt-textarea">Draft</textarea>';
  await wait(window, 80);
  assert.equal(posted()[0].command, 'pwd\nls');
  assert.match(document.querySelector('textarea').value, /^Draft\n\n--- Kitty command output ---/);
});

test('ChatGPT adds completed output to the id-less thread composer', async (t) => {
  const fixture = setup({
    chatGPT: true,
    command: '# kitty-runner-test',
    result: { output: 'Kitty Runner test successful\nSecond line' },
  });
  const { window } = fixture;
  t.after(() => window.close());
  const { document } = window;
  document.querySelector('#prompt-textarea').outerHTML =
    '<footer><div data-composer-markdown role="textbox" contenteditable="true"><p>Existing draft</p></div></footer>';
  document.querySelector('footer').insertAdjacentHTML('afterend', `
    <div data-dot-composer>
      <div data-composer-markdown role="textbox" contenteditable="true">Dot draft</div>
    </div>
    <div inert>
      <div data-composer-markdown role="textbox" contenteditable="true">Inactive draft</div>
    </div>`);

  fixture.userClick();
  await wait(window, 80);

  assert.match(document.querySelector('footer [role="textbox"]').textContent,
    /^Existing draft\n\n--- Kitty command output ---\nKitty Runner test successful\nSecond line\n--- End command output ---$/);
  assert.equal(document.querySelector('[data-dot-composer]').textContent.trim(), 'Dot draft');
  assert.equal(document.querySelector('[inert]').textContent.trim(), 'Inactive draft');
  assert.equal(fixture.posted().length, 1);
  assert.equal(fixture.requests.filter((request) => request.url.endsWith('/ack')).length, 1);
  assert.equal(fixture.sendClicks(), 0);
});

test('Dot appends literal bridge output to the active composer and leaves it as a draft', async (t) => {
  const output = 'Kitty Runner test successful\n<tag>';
  const fixture = setup({
    chatGPT: true, chatPath: '/dots/test-chat', result: { output },
  });
  const { window } = fixture;
  t.after(() => window.close());
  const { document } = window;
  document.querySelector('article').outerHTML = `
    <div class="message-list"><article class="message-row" data-dot-message="true">
      <pre><code class="language-bash"># kitty-runner-test</code></pre>
    </article></div>`;
  document.querySelector('#prompt-textarea').insertAdjacentHTML('afterend', `
    <div data-app-shell-active-page="false">
      <div data-dot-composer><div role="textbox" contenteditable="true">Inactive Dot draft</div></div>
    </div>
    <form data-dot-composer>
      <div role="textbox" contenteditable="true" class="ProseMirror"><p><strong>Existing Dot draft</strong></p></div>
      <button type="submit">Send</button>
    </form>`);
  const form = document.querySelector('form[data-dot-composer]');
  const input = form.querySelector('[role="textbox"]');
  let submitted = 0;
  let clickedSend = 0;
  const draftInputs = [];
  input.addEventListener('input', (event) => draftInputs.push(event.data));
  form.addEventListener('submit', (event) => { event.preventDefault(); submitted++; });
  form.querySelector('button').addEventListener('click', () => { clickedSend++; });

  await wait(window);
  fixture.userClick(document.querySelector('[data-claude-kitty-runner]'));
  await wait(window, 80);

  assert.equal(input.querySelector('strong').textContent, 'Existing Dot draft');
  assert.equal(input.textContent,
    'Existing Dot draft\n\n--- Kitty command output ---\n' + output + '\n--- End command output ---');
  assert.equal(input.querySelector('tag'), null);
  assert.deepEqual(draftInputs, ['\n\n--- Kitty command output ---\n' + output + '\n--- End command output ---']);
  assert.equal(document.querySelector('[data-app-shell-active-page="false"] [role="textbox"]').textContent, 'Inactive Dot draft');
  assert.equal(document.querySelector('#prompt-textarea').textContent, 'Existing draft');
  assert.deepEqual(fixture.posted(), [{ command: '# kitty-runner-test' }]);
  const jobRequests = fixture.requests.filter((request) => /\/api\/(?:run|jobs\/)/.test(request.url));
  assert.deepEqual(jobRequests.map((request) => request.method), ['POST', 'GET', 'POST']);
  assert.ok(jobRequests.every((request) => request.headers.Authorization === 'Bearer ' + TOKEN));
  assert.ok(jobRequests[2].url.endsWith('/ack'));
  assert.equal(submitted, 0);
  assert.equal(clickedSend, 0);

  // With no active Dot composer, the ordinary ChatGPT editor remains untouched.
  form.remove();
  fixture.userClick(document.querySelector('[data-claude-kitty-runner]'));
  await wait(window, 80);
  assert.equal(document.querySelector('[data-claude-kitty-runner]').textContent, 'Completed (composer missing)');
  assert.equal(document.querySelector('#prompt-textarea').textContent, 'Existing draft');
  assert.equal(fixture.requests.filter((request) => request.url.endsWith('/ack')).length, 1);
});

test('ChatGPT never writes to another conversation or an unrelated editor', async (t) => {
  for (const navigate of [true, false]) {
    const { window, button, userClick, requests } = setup({ chatGPT: true });
    t.after(() => window.close());
    userClick();
    const editor = window.document.querySelector('#prompt-textarea');
    if (navigate) window.history.pushState({}, '', '/c/elsewhere');
    else editor.id = 'unrelated';
    await wait(window, 80);
    assert.equal(editor.textContent, 'Existing draft');
    assert.match(button.textContent, navigate ? /chat changed/ : /composer missing/);
    assert.ok(!requests.some(request => request.url.endsWith('/ack')));
  }
});

const TABS = [
  { id: 'a'.repeat(16), label: 'Tab 1: ~/one (#1)', busy: false },
  { id: 'b'.repeat(16), label: 'Tab 2: <b>logs</b> (#2)', busy: true },
];
const [ONE, TWO] = TABS.map((tab) => tab.id);

test('a script on the page cannot run a command by clicking the button', async () => {
  const fixture = setup();
  fixture.button.click();
  fixture.button.dispatchEvent(new fixture.window.MouseEvent('click', { bubbles: true }));
  await wait(fixture.window, 60);
  assert.equal(fixture.runCount(), 0);
  fixture.dom.window.close();
});

test('one activated tab needs no list and receives the command', async () => {
  const fixture = setup({ targets: [TABS[0]] });
  await wait(fixture.window);
  assert.equal(fixture.host().style.display, 'none');
  fixture.userClick();
  await wait(fixture.window, 80);
  assert.deepEqual(fixture.posted(), [{ command: 'echo hello', target: ONE }]);
  fixture.dom.window.close();
});

test('two tabs show a list, nothing runs until one is chosen, and the choice is remembered', async () => {
  const fixture = setup({ targets: TABS });
  await wait(fixture.window);
  const select = fixture.select();
  assert.equal(fixture.host().style.display, 'inline-block');
  assert.equal(fixture.host().shadowRoot, null, 'tab names must not be readable through the page DOM');
  assert.equal(select.value, '');
  assert.deepEqual([...select.options].map((option) => option.textContent),
    ['Choose Kitty tab…', 'Tab 1: ~/one (#1)', 'Tab 2: <b>logs</b> (#2) (busy)']);

  fixture.userClick();
  await wait(fixture.window);
  assert.equal(fixture.runCount(), 0);
  assert.equal(fixture.button.textContent, 'Choose a Kitty tab');

  fixture.choose(TWO);
  assert.equal(fixture.button.textContent, 'Run in Kitty');
  assert.equal(fixture.storage.get('claude-kitty-runner:target'), TWO);
  fixture.userClick();
  assert.equal(fixture.select().disabled, true);
  await wait(fixture.window, 80);
  assert.deepEqual(fixture.posted(), [{ command: 'echo hello', target: TWO }]);
  assert.equal(fixture.select().disabled, false);
  assert.equal(fixture.select().value, TWO);
  fixture.dom.window.close();
});

test('the list appears on ChatGPT too, and the chosen tab receives the command', async () => {
  const fixture = setup({ chatGPT: true, targets: TABS, stored: { 'claude-kitty-runner:target': TWO } });
  await wait(fixture.window);
  assert.equal(fixture.host().style.display, 'inline-block');
  assert.equal(fixture.select().value, TWO);
  fixture.choose(ONE);
  fixture.userClick();
  await wait(fixture.window, 80);
  assert.deepEqual(fixture.posted(), [{ command: 'echo hello', target: ONE }]);
  fixture.dom.window.close();
});

test('when the chosen tab is gone nothing is sent to another one without a new choice', async () => {
  const fixture = setup({ targets: [TABS[0]], stored: { 'claude-kitty-runner:target': TWO } });
  await wait(fixture.window);
  assert.equal(fixture.host().style.display, 'inline-block');
  assert.equal(fixture.select().value, '');
  fixture.userClick();
  await wait(fixture.window);
  assert.equal(fixture.runCount(), 0);
  fixture.choose(ONE);
  fixture.userClick();
  await wait(fixture.window, 80);
  assert.deepEqual(fixture.posted(), [{ command: 'echo hello', target: ONE }]);
  fixture.dom.window.close();
});

test('a tab closed after the list was read is reported and the list is read again', async () => {
  const fixture = setup({ targets: TABS, stored: { 'claude-kitty-runner:target': TWO } });
  await wait(fixture.window);
  fixture.bridge.targets = [TABS[0]];
  fixture.bridge.runError = 'target_missing';
  fixture.userClick();
  await wait(fixture.window, 80);
  assert.equal(fixture.button.textContent, 'Choose a Kitty tab');
  assert.equal(fixture.button.disabled, false);
  assert.equal(fixture.select().value, '');
  assert.equal(fixture.select().options.length, 2);
  fixture.dom.window.close();
});

test('a busy tab is named as such', async () => {
  const fixture = setup({ targets: TABS, stored: { 'claude-kitty-runner:target': TWO }, runError: 'runner_busy' });
  await wait(fixture.window);
  fixture.userClick();
  await wait(fixture.window, 80);
  assert.equal(fixture.button.textContent, 'Tab busy');
  fixture.dom.window.close();
});

test('a stored old default port is moved once', async () => {
  const old = 'http://127.0.0.1:8765';
  const fixture = setup({ stored: { 'claude-kitty-runner:bridge-url': old } });
  await wait(fixture.window);
  assert.ok(fixture.requests.length > 0);
  assert.ok(fixture.requests.every((request) => request.url.startsWith('http://127.0.0.1:18765/')));
  fixture.dom.window.close();
});

test('the old port entered after the move is kept', async () => {
  const old = 'http://127.0.0.1:8765';
  const fixture = setup({ stored: { 'claude-kitty-runner:bridge-url': old, 'claude-kitty-runner:port-18765': true } });
  await wait(fixture.window);
  assert.ok(fixture.requests.length > 0);
  assert.ok(fixture.requests.every((request) => request.url.startsWith(old + '/')));
  fixture.dom.window.close();
});
