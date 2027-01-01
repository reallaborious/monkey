import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { ROOT, readScript, parseMeta } from '../scripts/lib.mjs';

const source = readScript('claude-pwsh-runner.user.js');
const cwd = join(ROOT, 'claude-pwsh-runner');
const windows = process.platform === 'win32';
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

test('PowerShell runner enforces authentication, serial execution and result lifecycle', {
  skip: !windows && !hasPwsh, timeout: 60000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pwsh runner '));
  const env = { ...process.env, CLAUDE_PWSH_RUNNER_HOME: join(dir, 'config'), LOCALAPPDATA: dir };
  const args = ['-NoProfile', '-NonInteractive', '-Command'];
  const child = spawn('pwsh', [...args, '. ./runner.ps1; Start-ClaudeRunner -Port 0'], { cwd, env });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data; });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 200 && child.exitCode === null && !log.includes('listening on'); i++) await delay(100);
  const port = log.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, log);
  const token = readFileSync(join(env.CLAUDE_PWSH_RUNNER_HOME, 'token'), 'utf8').trim();
  assert.ok(token.length >= 40 && !log.includes(token));
  async function request(path, body, status = 200, key = token) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  const submit = async command => (await request('run', { command }, 202)).job_id;
  async function finish(id) {
    for (let i = 0; i < 80; i++) {
      const job = await request('jobs/' + id);
      if (!['dispatching', 'running'].includes(job.status)) return job;
      await delay(100);
    }
    assert.fail('Job timed out');
  }

  await request('health', null, 401, 'invalid');
  await request('run', { command: 'Get-Location' }, 401, 'invalid');
  await request('run', { command: '' }, 400);
  assert.equal((await request('health')).pid, child.pid);
  const id = await submit('$global:probe = 41\n"Привет $probe"');
  const result = await finish(id);
  assert.equal(result.status, 'completed');
  assert.equal(result.exit_code, 0);
  assert.match(result.output, /Привет 41/);
  await request('jobs/' + id + '/ack', {});
  await request('jobs/' + id + '/ack', {});
  await request('jobs/' + id, null, 404);
  assert.equal((await finish(await submit('$global:probe + 1'))).output, '42');
  assert.equal((await finish(await submit(windows ? 'cmd.exe /c exit 7' : '/bin/sh -c "exit 7"'))).exit_code, 7);
  assert.equal((await finish(await submit('throw "failure"'))).exit_code, 1);
  assert.equal((await finish(await submit('exit 9'))).exit_code, 9);
  const busy = await submit('Start-Sleep 15');
  await request('run', { command: 'Get-Location' }, 409);
  await request('jobs/' + busy + '/ack', {}, 409);
  assert.equal((await request('release', { force: true })).released, busy);
  assert.equal((await finish(busy)).status, 'released');
  assert.equal((await finish(await submit('"ready"'))).output, 'ready');
});

test('Windows installer and logon task use the current user without elevation', { skip: !windows }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'pwsh install '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Inspect the exact registration arguments without registering anything on the CI host.
  const check = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    function Assert-RunnerDefinition {
      param($TaskName, $TaskPath, $Action, $Principal, $Trigger, $Settings, $Description)
      $me = [Security.Principal.WindowsIdentity]::GetCurrent()
      if ($Principal.UserId -ne $me.Name -or $Principal.RunLevel -ne 'Limited' -or $Principal.LogonType -ne 'Interactive') { throw 'Principal' }
      if ($Trigger.UserId -ne $me.Name -or $Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Settings' }
      if ($TaskName -ne "Claude-Pwsh-Runner-$($me.User.Value)") { throw 'Wrong task' }
      if ($Action.Execute -ne (Join-Path $PSHOME 'pwsh.exe') -or $Action.Arguments -notlike '*-NoProfile -NonInteractive -File "*service.ps1" Run -ExpectedSid *') { throw 'Action' }
    }
    ./install.ps1
    $manager = Join-Path $env:LOCALAPPDATA 'claude-pwsh-runner/service.ps1'
    $definition = & $manager Definition
    Assert-RunnerDefinition @definition
    $token = Join-Path $env:CLAUDE_PWSH_RUNNER_HOME token
    $acl = Get-Acl -LiteralPath $token
    if (-not $acl.AreAccessRulesProtected) { throw 'Inherited token access' }
    $before = Get-Content -LiteralPath $token
    ./install.ps1
    if ((Get-Content -LiteralPath $token) -cne $before) { throw 'Token changed' }
    $rejected = $false
    try { & $manager Run -ExpectedSid 'S-1-0-0' }
    catch {
      if ($_.Exception.Message -notlike '*registered user*') { throw }
      $rejected = $true
    }
    if (-not $rejected) { throw 'Wrong identity accepted' }
    # A caught throw as the last statement leaves pwsh -Command with exit code 1.
    exit 0
  `], { cwd, timeout: 30000, encoding: 'utf8',
    env: { ...process.env, LOCALAPPDATA: dir, CLAUDE_PWSH_RUNNER_HOME: join(dir, 'config') } });
  assert.equal(check.status, 0, check.stderr || String(check.error));
});

function page(t, chatGPT, { lost = false } = {}) {
  const editor = chatGPT
    ? '<div id="prompt-textarea" contenteditable="true">Draft</div>'
    : '<div data-cds="ChatComposerEditor"><textarea data-testid="chat-input">Draft</textarea></div>';
  const dom = new JSDOM(`<main><article data-message-author-role="assistant">
    <pre><code class="language-pwsh">Get-Date</code></pre>
    <pre><code class="language-bash">pwd</code></pre>
    <pre><code>no language</code></pre></article>
    <div data-message-author-role="user"><pre data-language="ps1">user code</pre></div>
    <form>${editor}<button id="send">Send</button></form></main>`, {
    url: chatGPT ? 'https://chatgpt.com/c/original' : 'https://claude.ai/chat/original',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  t.after(() => window.close());
  const { document } = window;
  const requests = [];
  const handlers = new WeakMap();
  // jsdom clicks are untrusted. Capture the real listener to simulate a user click separately.
  const listen = window.HTMLButtonElement.prototype.addEventListener;
  window.HTMLButtonElement.prototype.addEventListener = function (type, fn, options) {
    if (type === 'click') handlers.set(this, fn);
    return listen.call(this, type, fn, options);
  };
  let sends = 0;
  document.querySelector('#send').onclick = () => { sends++; };
  window.HTMLElement.prototype.getClientRects = () => [{}];
  window.GM_getValue = (key, fallback) => key.endsWith(':token') ? 'x'.repeat(64) : fallback;
  window.GM_addStyle = window.GM_registerMenuCommand = () => {};
  window.GM_xmlhttpRequest = options => {
    requests.push(options);
    if (lost) return options.onerror();
    const reply = options.method === 'GET'
      ? { status: 'completed', output: 'ok', exit_code: 7 }
      : { job_id: 'job' };
    options.onload({ status: 200, responseText: JSON.stringify(reply) });
  };
  window.eval(source);
  const buttons = () => document.querySelectorAll('[data-claude-pwsh-runner]');
  const click = (button = buttons()[0]) => handlers.get(button)({ isTrusted: true, detail: 1 });
  const draft = () => document.querySelector('#prompt-textarea')?.textContent ?? document.querySelector('textarea').value;
  return { window, document, buttons, click, requests, draft, sends: () => sends };
}

test('userscript scope is limited to Claude, ChatGPT and the loopback runner', () => {
  const meta = parseMeta(source);
  assert.deepEqual(meta.match, ['https://claude.ai/*', 'https://chatgpt.com/*']);
  assert.deepEqual(meta.connect, ['127.0.0.1']);
});

for (const chatGPT of [false, true]) {
  test((chatGPT ? 'ChatGPT' : 'Claude') + ' dispatches a trusted click once and preserves the unsent draft', async t => {
    const p = page(t, chatGPT);
    assert.equal(p.buttons().length, 1);
    p.buttons()[0].click();
    assert.equal(p.requests.length, 0);
    p.document.querySelector('pre').innerHTML = '<code data-language="ps1">Get-Location<br>Get-Date</code>';
    p.click();
    p.click();
    await delay(0);
    assert.equal(JSON.parse(p.requests[0].data).command, 'Get-Location\nGet-Date');
    assert.deepEqual(p.requests.map(r => r.url), ['run', 'jobs/job', 'jobs/job/ack'].map(path => 'http://127.0.0.1:8766/api/' + path));
    assert.match(p.draft(), /^Draft\n\n--- pwsh command output ---[\s\S]*ok\nExit code: 7/);
    assert.equal(p.sends(), 0);
  });
}

test('ChatGPT excludes incomplete editors and extracts only complete CodeMirror lines', async t => {
  const p = page(t, true);
  p.document.querySelector('article').innerHTML = `
    <div data-code-block="true"><button>Copy</button><pre><div class="cm-editor">
      <div class="cm-content" data-language="powershell"><div class="cm-line">"héllo"</div>
        <div class="cm-line"><br></div><div class="cm-line">  Get-Date</div></div>
    </div></pre></div>
    <div class="cm-editor"><div class="cm-content" data-language="pwsh">
      <div class="cm-line">partial</div><div class="cm-gap"></div>
    </div></div>`;
  await new Promise(resolve => p.window.requestAnimationFrame(resolve));
  await new Promise(resolve => p.window.requestAnimationFrame(resolve));
  assert.equal(p.buttons().length, 1);
  p.click();
  assert.equal(JSON.parse(p.requests[0].data).command, '"héllo"\n\n  Get-Date');
  p.window.history.pushState({}, '', '/c/different');
  await delay(0);
  assert.equal(p.draft(), 'Draft');
  assert.equal(p.requests.length, 2);
});

test('lost submission response disables the button without replaying', async t => {
  const p = page(t, true, { lost: true });
  p.click();
  await delay(0);
  p.click();
  assert.equal(p.buttons()[0].disabled, true);
  assert.equal(p.requests.length, 1);
  assert.equal(p.draft(), 'Draft');
});
