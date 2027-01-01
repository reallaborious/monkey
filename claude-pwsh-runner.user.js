// ==UserScript==
// @name         Claude: Pwsh Runner 1.0.1
// @namespace    local.claude.pwsh-runner
// @version      1.0.1
// @description  Runs PowerShell blocks in the local Windows runner and appends results to Claude or ChatGPT drafts.
// @author       reallaborious
// @match        https://claude.ai/*
// @match        https://chatgpt.com/*
// @inject-into  content
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNkOTc3NTciLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjM0IiByPSIxNyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjQiLz48cGF0aCBkPSJNMzIgMjR2MTBsNyA1IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTI3IDEyaDEwIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @connect      127.0.0.1
// ==/UserScript==

(() => {
  'use strict';

  const LOG = '[claude-pwsh-runner]';
  const TOKEN_KEY = 'claude-pwsh-runner:token';
  const BRIDGE_KEY = 'claude-pwsh-runner:bridge-url';
  const DEFAULT_BRIDGE = 'http://127.0.0.1:8766';
  const BUTTON_ATTR = 'data-claude-pwsh-runner';
  const CHATGPT = location.hostname === 'chatgpt.com';
  const BLOCK_SELECTOR = CHATGPT
    ? 'pre, [data-code-block="true"], [data-markdown-copy="code-block"], .cm-editor'
    : 'pre';
  const SUPPORTED_LANGUAGES = new Set(['powershell', 'pwsh', 'ps1']);
  const MAX_POLL_MS = 30 * 60 * 1000;
  const RECONNECT_LIMIT = 20; // consecutive transport failures (about 20 s) before the runner is declared unreachable
  const observerOptions = { childList: true, subtree: true };
  if (CHATGPT) {
    observerOptions.characterData = true;
    observerOptions.attributeFilter = ['class', 'data-language', 'lang', 'data-code-block', 'data-markdown-copy'];
  }

  function bridgeBaseUrl() {
    const value = String(GM_getValue(BRIDGE_KEY, DEFAULT_BRIDGE) || DEFAULT_BRIDGE).trim().replace(/\/+$/, '');
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value)) {
      throw new Error('Bridge URL must use http://127.0.0.1:<port>.');
    }
    return value;
  }

  function configureBridge() {
    const token = window.prompt(
      'Paste the token printed by claude-runner-token in the pwsh Runner window. It is stored in Violentmonkey script storage.',
      ''
    );
    if (token === null) return;
    const value = token.trim();
    if (value.length < 40) {
      window.alert('The runner token is invalid or too short.');
      return;
    }
    GM_setValue(TOKEN_KEY, value);
    const currentUrl = String(GM_getValue(BRIDGE_KEY, DEFAULT_BRIDGE) || DEFAULT_BRIDGE);
    const url = window.prompt('Local runner URL (loopback only).', currentUrl);
    if (url !== null) {
      const normalized = url.trim().replace(/\/+$/, '');
      if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(normalized)) {
        window.alert('Only http://127.0.0.1:<port> is permitted.');
        return;
      }
      GM_setValue(BRIDGE_KEY, normalized);
    }
  }

  // Stops the command that is running in the Runner window and frees the Runner.
  async function releaseRunner() {
    try {
      const result = await authenticatedRequest('POST', '/api/release', { force: true });
      window.alert(result.released
        ? 'Stopped and released job ' + result.released + '. The Runner is free.'
        : 'No job was holding the Runner.');
    } catch (error) {
      window.alert('Release failed: ' + String((error && error.message) || error));
    }
  }

  try {
    GM_registerMenuCommand('Configure pwsh runner token', configureBridge);
    GM_registerMenuCommand('Stop running pwsh job', () => { releaseRunner(); });
  } catch (error) {
    console.warn(LOG, 'Could not register menu commands.', error);
  }

  GM_addStyle(
    '.claude-pwsh-runner-button{display:inline-flex;align-items:center;margin:6px 0 10px;padding:5px 10px;'
    + 'border:1px solid var(--border-300,rgba(128,128,128,.35));border-radius:7px;background:var(--bg-000,transparent);'
    + 'color:var(--text-100,inherit);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;}'
    + '.claude-pwsh-runner-button:hover:not(:disabled){background:var(--bg-100,rgba(128,128,128,.12));}'
    + '.claude-pwsh-runner-button:disabled{opacity:.7;cursor:progress;}'
  );

  function languageFor(pre, code) {
    const wrapper = code.closest('[data-language], [lang], [class*="language-"]');
    const values = [
      code && code.getAttribute('data-language'),
      code && code.getAttribute('lang'),
      pre && pre.getAttribute('data-language'),
      pre && pre.getAttribute('lang'),
      wrapper && wrapper.getAttribute('data-language'),
      wrapper && wrapper.getAttribute('lang'),
      code && code.className,
      pre && pre.className,
      wrapper && wrapper.className,
    ].filter(Boolean).join(' ').toLowerCase();

    const match = values.match(/(?:^|[\s:_-])(?:language-)?(powershell|pwsh|ps1)(?=$|[\s:_-])/);
    return match ? match[1] : '';
  }

  function readBlock(block) {
    if (block.parentElement?.closest(BLOCK_SELECTOR)) return null;
    if (CHATGPT && !block.closest('[data-message-author-role="assistant"], [data-turn="assistant"], [data-chatgpt-search-unit-key$=":a"]')) return null;
    if (block.closest('form, #prompt-textarea, [contenteditable="true"], [data-message-author-role="user"]')) return null;

    const content = block.querySelector('.cm-content');
    const source = block.querySelector('[data-code-block-source="true"]');
    const code = content || source?.querySelector('code') || source || block.querySelector('code')
      || (block.matches('pre') && !block.querySelector('button') ? block : null);
    if (!code) return null;
    const pre = code.closest('pre') || block;
    const language = languageFor(pre, code) || languageFor(block, block);
    if (content) {
      // Virtualized or folded text would run only a fragment of the command.
      if (content.querySelector('.cm-gap, .cm-line div, .cm-foldPlaceholder')) return null;
      const lines = Array.from(content.querySelectorAll('.cm-line'), line => line.textContent);
      return { language, text: lines.join('\n') };
    }
    if (!code.querySelector('br')) return { language, text: code.textContent };
    const copy = code.cloneNode(true);
    for (const br of copy.querySelectorAll('br')) br.replaceWith('\n');
    return { language, text: copy.textContent };
  }

  function eligibleCodeBlock(pre) {
    if (!(pre instanceof HTMLElement)) return null;
    if (pre.closest('[data-testid="chat-input"], [data-cds="ChatComposerEditor"]')) return null;
    const block = readBlock(pre);
    if (!block) return null;
    const label = block.language;
    if (!SUPPORTED_LANGUAGES.has(label) || !block.text.trim()) return null;
    return { language: label, command: block.text };
  }

  function setButtonStatus(button, text, title, disabled) {
    button.textContent = text;
    button.title = title || text;
    button.disabled = !!disabled;
    button.setAttribute('aria-label', button.title);
  }

  function addButtons() {
    for (const pre of document.querySelectorAll(BLOCK_SELECTOR)) {
      if (!pre.isConnected) continue;
      const sibling = pre.nextElementSibling;
      const existing = sibling && sibling.hasAttribute(BUTTON_ATTR) ? sibling : null;
      const block = eligibleCodeBlock(pre);

      if (!block) {
        // Block became ineligible (e.g. language label arrived while streaming).
        if (existing && existing.dataset.running !== 'true') existing.remove();
        continue;
      }
      if (existing) {
        existing.dataset.language = block.language;
        continue;
      }

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'claude-pwsh-runner-button';
      button.setAttribute(BUTTON_ATTR, 'true');
      button.dataset.language = block.language;
      setButtonStatus(button, 'Run in pwsh', 'Execute this PowerShell block in the local pwsh runner.', false);
      button.addEventListener('click', (event) => {
        if (!event.isTrusted || event.detail > 1 || !button.isConnected) return;
        // React may replace the block while leaving our sibling button in place.
        const target = button.previousElementSibling;
        if (!target?.matches(BLOCK_SELECTOR)) return;
        const current = eligibleCodeBlock(target);
        if (current) runCommand(button, current.command);
      });
      pre.insertAdjacentElement('afterend', button);
    }
  }

  function gmRequest(options) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        ...options,
        onload: (response) => {
          let payload;
          try {
            payload = JSON.parse(response.responseText || '{}');
          } catch (_error) {
            const error = new Error('Runner returned invalid JSON (HTTP ' + response.status + ').');
            error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
            error.status = response.status;
            reject(error);
            return;
          }
          if (response.status < 200 || response.status >= 300) {
            // The runner always answers {error: "<code>", message: "<text>"}. Anything else
            // (for example an object under "error") means another service owns this port.
            const foreign = payload && typeof payload.error === 'object' && payload.error !== null;
            const text = foreign
              ? 'Unexpected reply: the service on this port is not the pwsh runner (HTTP ' + response.status + ').'
              : String((payload && (payload.message || payload.error)) || ('Runner HTTP ' + response.status));
            const error = new Error(text);
            error.uncertain = false;
            error.status = response.status;
            error.code = !foreign && payload && typeof payload.error === 'string' ? payload.error : '';
            reject(error);
            return;
          }
          resolve(payload);
        },
        onerror: () => {
          const error = new Error('Cannot connect to the pwsh runner. Check the Windows task or start claude-runner-on.');
          error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
          error.status = 0;
          reject(error);
        },
        ontimeout: () => {
          const error = new Error('Local runner request timed out.');
          error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
          error.status = 0;
          reject(error);
        },
      });
    });
  }

  function authenticatedRequest(method, path, body) {
    const token = String(GM_getValue(TOKEN_KEY, '') || '').trim();
    if (token.length < 40) throw new Error('Configure the pwsh runner token in Violentmonkey first.');
    const url = bridgeBaseUrl() + path;
    const options = {
      method,
      url,
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      timeout: 15000,
    };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.data = JSON.stringify(body);
    }
    return gmRequest(options);
  }

  function composerInput() {
    const selectors = CHATGPT ? [
      '#prompt-textarea[contenteditable="true"]',
      'textarea#prompt-textarea, textarea[name="prompt-textarea"]',
    ] : [
      '[data-cds="ChatComposerEditor"] [data-testid="chat-input"]',
      '[data-cds="ChatComposerEditor"] .ProseMirror[contenteditable="true"]',
    ];
    for (const selector of selectors) {
      const candidates = [...document.querySelectorAll(selector)].filter((element) =>
        element instanceof HTMLElement && element.getClientRects().length > 0
      );
      if (candidates.length) return candidates[candidates.length - 1];
    }
    return null;
  }

  function composerText(input) {
    if (!input) return '';
    // Read-only inspection for separator placement: do not normalize or rewrite the draft.
    if (typeof input.value === 'string') return input.value;
    if (typeof input.innerText === 'string') return input.innerText;
    return input.textContent || '';
  }

  function appendComposerText(input, text) {
    if (!input) return false;
    input.focus({ preventScroll: true });

    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
      const end = input.value.length;
      input.setRangeText(text, end, end, 'end');
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      const inserted = document.execCommand('insertText', false, text);
      if (inserted) return true;
    } catch (_error) {
      // Use a non-destructive append fallback below.
    }

    const paragraph = document.createElement('p');
    paragraph.appendChild(document.createTextNode(text));
    input.appendChild(paragraph);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return true;
  }

  function formatResult(command, result) {
    const output = String(result.output || '');
    const body = output
      ? output + (output.endsWith('\n') ? '' : '\n')
      : '(no output)\n';
    return '--- pwsh command output ---\n'
      + 'PS> ' + command + '\n'
      + body
      + 'Exit code: ' + result.exit_code + '\n'
      + (result.output_truncated ? '[Output was truncated by the local runner limit]\n' : '')
      + '--- End command output ---';
  }

  const TERMINAL_LABELS = {
    aborted: 'Interrupted — check pwsh',
    lost: 'Runner lost — check pwsh',
    released: 'Stopped — check pwsh',
  };

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  async function pollJob(button, jobId, command, startedAt, originalPath) {
    let failures = 0;
    while (Date.now() - startedAt < MAX_POLL_MS) {
      let job;
      try {
        job = await authenticatedRequest('GET', '/api/jobs/' + encodeURIComponent(jobId));
        failures = 0;
      } catch (error) {
        // Only transport failures are worth retrying. A definite answer from the runner is final.
        if (error && error.status === 404) {
          setButtonStatus(button, 'Job unknown to runner', 'The runner no longer knows this job (restarted, released or expired). Output was not recovered. Check the pwsh window before rerunning.', false);
          return;
        }
        if (error && (error.status === 401 || error.status === 403)) {
          setButtonStatus(button, 'Runner authentication failed', String(error.message || 'Token rejected.') + ' Reconfigure the token in the Violentmonkey menu.', false);
          return;
        }
        if (++failures >= RECONNECT_LIMIT) {
          setButtonStatus(button, 'Runner unreachable — check pwsh', 'The runner stopped answering (the window was closed or Ctrl+C was pressed). The command was submitted once and may have run; it is not sent again. Check the pwsh window before rerunning.', false);
          return;
        }
        setButtonStatus(button, 'Reconnecting to pwsh runner…', 'The command was already submitted. Waiting for the runner to answer; it will not be sent again.', true);
        await sleep(1000);
        continue;
      }
      if (job.status === 'completed') {
        if (location.pathname + location.search !== originalPath) {
          setButtonStatus(button, 'Completed (chat changed)', 'Command completed, but you navigated to another chat. Output was not inserted. The Runner is free; check the original chat before running another command.', false);
          return;
        }
        const input = composerInput();
        if (!input) {
          setButtonStatus(button, 'Completed (composer missing)', 'Command completed, but the chat composer was not available. The Runner is free; do not rerun this command.', false);
          return;
        }
        const current = composerText(input);
        const separator = current ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
        const inserted = appendComposerText(input, separator + formatResult(command, job));
        if (!inserted) {
          setButtonStatus(button, 'Completed (not inserted)', 'Command completed, but output could not be inserted. The Runner is free; do not rerun.', false);
          return;
        }
        let acknowledged = false;
        while (!acknowledged && Date.now() - startedAt < MAX_POLL_MS) {
          try {
            await authenticatedRequest('POST', '/api/jobs/' + encodeURIComponent(jobId) + '/ack');
            acknowledged = true;
          } catch (error) {
            if (error && error.status && error.status !== 0 && error.status < 500) {
              // The runner answered definitively; retrying cannot change the outcome.
              break;
            }
            setButtonStatus(button, 'Output added (reconnecting)…', 'Output is already in the draft. Waiting for the runner to confirm acknowledgement.', true);
            await sleep(1000);
          }
        }
        const suffix = job.exit_code === 0 ? 'success' : 'exit ' + job.exit_code;
        setButtonStatus(button, 'Run in pwsh', 'Last command completed: ' + suffix + '. Output was added to the draft; Send was not clicked.', false);
        return;
      }
      if (TERMINAL_LABELS[job.status]) {
        setButtonStatus(
          button,
          TERMINAL_LABELS[job.status],
          String(job.error || job.status) + ' The Runner is free. Output was not inserted; check the pwsh window before rerunning.',
          false
        );
        return;
      }
      setButtonStatus(button, 'Running in pwsh…', 'Waiting for the command to finish in the Runner window.', true);
      await sleep(600);
    }
    setButtonStatus(button, 'Still running / uncertain', 'No result was received within 30 minutes. The runner will not retry the command. Use the Violentmonkey menu "Stop running pwsh job" if it is stuck.', false);
  }

  async function runCommand(button, command) {
    if (button.disabled || button.dataset.running === 'true') return;
    if (!command.trim()) {
      setButtonStatus(button, 'No PowerShell command', 'The code block is currently empty. Wait for the response to finish generating it, then try again.', false);
      return;
    }
    button.dataset.running = 'true';
    setButtonStatus(button, 'Starting in pwsh…', 'Submitting this command once. Do not click again.', true);
    const originalPath = location.pathname + location.search;
    const startedAt = Date.now();

    let submitted = false;
    try {
      const response = await authenticatedRequest('POST', '/api/run', { command });
      submitted = true;
      if (!response.job_id) {
        const error = new Error('Runner accepted the request but did not return a job ID. Check the Runner window before retrying.');
        error.uncertain = true;
        throw error;
      }
      setButtonStatus(button, 'Running in pwsh…', 'Command was sent once. Waiting for it to finish.', true);
      await pollJob(button, response.job_id, command, startedAt, originalPath);
    } catch (error) {
      const uncertain = submitted || !!(error && error.uncertain);
      let label = uncertain ? 'Execution outcome uncertain — check pwsh' : 'pwsh runner error';
      if (!uncertain && error && error.code === 'runner_busy') label = 'Runner busy';
      setButtonStatus(
        button,
        label,
        String(error && error.message || error) + (uncertain ? ' Do not retry this command until the Runner window has been checked.' : ''),
        uncertain
      );
    } finally {
      delete button.dataset.running;
    }
  }

  let scanQueued = false;
  function scheduleScan() {
    // Closing the page can deliver one last batch of mutations after teardown.
    if (scanQueued || !window.document) return;
    scanQueued = true;
    window.requestAnimationFrame(() => {
      scanQueued = false;
      addButtons();
    });
  }

  const observer = new MutationObserver((changes) => {
    if (!CHATGPT || changes.some(change => change.type === 'childList'
      || change.target.parentElement?.closest(BLOCK_SELECTOR)
      || change.target.matches?.(BLOCK_SELECTOR))) scheduleScan();
  });
  observer.observe(document.documentElement, observerOptions);
  window.addEventListener('popstate', scheduleScan);
  window.addEventListener('urlchange', scheduleScan);
  addButtons();
})();
