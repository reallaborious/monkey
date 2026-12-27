// ==UserScript==
// @name         Claude: Kitty Runner 1.0.4
// @namespace    local.claude.kitty-runner
// @version      1.0.4
// @description  Runs shell-like and unlabelled code blocks in a configured Kitty window and appends the result to the current Claude or ChatGPT draft.
// @author       reallaborious
// @match        https://claude.ai/*
// @match        https://chatgpt.com/*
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

  const LOG = '[claude-kitty-runner]';
  const TOKEN_KEY = 'claude-kitty-runner:token';
  const BRIDGE_KEY = 'claude-kitty-runner:bridge-url';
  const DEFAULT_BRIDGE = 'http://127.0.0.1:8765';
  const BUTTON_ATTR = 'data-claude-kitty-runner';
  const CHATGPT = location.hostname === 'chatgpt.com';
  const BLOCK_SELECTOR = CHATGPT
    ? 'pre, [data-code-block="true"], [data-markdown-copy="code-block"], .cm-editor'
    : 'pre';
  // Labels treated as shell code.
  const SHELL_LANGUAGES = new Set([
    'bash', 'sh', 'zsh', 'ksh', 'dash', 'ash', 'fish', 'csh', 'tcsh',
    'shell', 'shellscript', 'shell-script', 'shellsession', 'shell-session',
    'bash-session', 'sh-session', 'zsh-session',
    'console', 'terminal', 'term', 'tty', 'command', 'cmd-line',
  ]);
  // Labels that show a transcript: lines starting with "$ " or "% " are the commands.
  const PROMPT_LANGUAGES = new Set([
    'shellsession', 'shell-session', 'bash-session', 'sh-session', 'zsh-session',
    'console', 'terminal', 'term', 'tty',
  ]);
  // Labels equivalent to "no language": these blocks are eligible too.
  const UNLABELLED_LANGUAGES = new Set([
    '', 'none', 'text', 'txt', 'plain', 'plaintext', 'nohighlight', 'no-highlight', 'unknown', 'undefined',
  ]);
  const MAX_POLL_MS = 30 * 60 * 1000;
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
    const current = String(GM_getValue(TOKEN_KEY, '') || '');
    const token = window.prompt(
      'Paste the token from the local Claude Kitty bridge. It is stored in Violentmonkey script storage.',
      ''
    );
    if (token === null) return;
    const value = token.trim();
    if (value.length < 40) {
      window.alert('The bridge token is invalid or too short.');
      return;
    }
    GM_setValue(TOKEN_KEY, value);
    const currentUrl = String(GM_getValue(BRIDGE_KEY, DEFAULT_BRIDGE) || DEFAULT_BRIDGE);
    const url = window.prompt('Local bridge URL (loopback only).', currentUrl);
    if (url !== null) {
      const normalized = url.trim().replace(/\/+$/, '');
      if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(normalized)) {
        window.alert('Only http://127.0.0.1:<port> is permitted.');
        return;
      }
      GM_setValue(BRIDGE_KEY, normalized);
    }
  }

  // Releases a Runner held by an unfinished job. The bridge refuses while a program is still
  // running in the Kitty window; a forced release needs an explicit confirmation here.
  async function releaseRunner(force) {
    try {
      const result = await authenticatedRequest('POST', '/api/release', { force: !!force });
      window.alert(result.released
        ? 'Released job ' + result.released + '. The Runner is free.'
        : 'No job was holding the Runner.');
    } catch (error) {
      if (!force && error && error.code === 'shell_busy') {
        if (window.confirm(String(error.message) + '\n\nForce release anyway?')) {
          await releaseRunner(true);
        }
        return;
      }
      window.alert('Release failed: ' + String((error && error.message) || error));
    }
  }

  try {
    GM_registerMenuCommand('Configure Kitty bridge token', configureBridge);
    GM_registerMenuCommand('Release stuck Kitty job', () => { releaseRunner(false); });
  } catch (error) {
    console.warn(LOG, 'Could not register menu commands.', error);
  }

  GM_addStyle(
    '.claude-kitty-runner-button{display:inline-flex;align-items:center;margin:6px 0 10px;padding:5px 10px;'
    + 'border:1px solid var(--border-300,rgba(128,128,128,.35));border-radius:7px;background:var(--bg-000,transparent);'
    + 'color:var(--text-100,inherit);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;}'
    + '.claude-kitty-runner-button:hover:not(:disabled){background:var(--bg-100,rgba(128,128,128,.12));}'
    + '.claude-kitty-runner-button:disabled{opacity:.7;cursor:progress;}'
  );

  function classLabel(element) {
    if (!element || typeof element.className !== 'string') return '';
    const classes = element.className.toLowerCase();
    const prefixed = classes.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/);
    if (prefixed) return prefixed[1];
    // Bare class token equal to a known shell label.
    for (const token of classes.split(/\s+/)) {
      if (SHELL_LANGUAGES.has(token)) return token;
    }
    return '';
  }

  function attributeLabel(element) {
    if (!element || !element.getAttribute) return '';
    const language = String(element.getAttribute('data-language') || '').trim().toLowerCase();
    if (language) return language;
    // `lang` usually names a human language, so only a shell label counts.
    const lang = String(element.getAttribute('lang') || '').trim().toLowerCase();
    return SHELL_LANGUAGES.has(lang) ? lang : '';
  }

  // Returns the detected language label, or '' when the block carries none.
  function languageFor(pre, code) {
    const wrapper = (CHATGPT ? code : pre).closest('[data-language], [lang], [class*="language-"]');
    const candidates = [
      attributeLabel(code), classLabel(code),
      attributeLabel(pre), classLabel(pre),
      attributeLabel(wrapper), classLabel(wrapper),
    ];
    for (const value of candidates) {
      if (value && !UNLABELLED_LANGUAGES.has(value)) return value;
    }
    return '';
  }

  function extractCommand(text, language) {
    if (!PROMPT_LANGUAGES.has(language)) return text;
    const out = [];
    let found = false;
    let continuing = false;
    for (const line of text.split('\n')) {
      const prompt = line.match(/^\s*[$%]\s(.*)$/);
      if (prompt) {
        out.push(prompt[1]);
        found = true;
        continuing = /\\\s*$/.test(prompt[1]);
      } else if (continuing) {
        out.push(line);
        continuing = /\\\s*$/.test(line);
      }
    }
    return found ? out.join('\n') : text;
  }

  // ChatGPT can render a single fence as a wrapper, a pre and a CodeMirror editor.
  // Attach one button outside the outermost block. Never include toolbar text.
  function readBlock(block) {
    if (!CHATGPT) {
      const code = block.querySelector('code') || block;
      return { language: languageFor(block, code), text: code.textContent };
    }
    if (block.parentElement?.closest(BLOCK_SELECTOR)) return null;
    if (!block.closest('[data-message-author-role="assistant"], [data-turn="assistant"], [data-chatgpt-search-unit-key$=":a"]')) return null;
    if (block.closest('form, #prompt-textarea, [contenteditable="true"], [data-message-author-role="user"]')) return null;

    const content = block.querySelector('.cm-content');
    const source = block.querySelector('[data-code-block-source="true"]');
    const code = content || source?.querySelector('code') || source || block.querySelector('code')
      || (block.matches('pre') && !block.children.length ? block : null);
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
    if (!SHELL_LANGUAGES.has(label) && !UNLABELLED_LANGUAGES.has(label)) return null;
    const command = extractCommand(block.text, label);
    if (!command.trim()) return null;
    return { language: label || 'unlabelled', command };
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
      button.className = 'claude-kitty-runner-button';
      button.setAttribute(BUTTON_ATTR, 'true');
      button.dataset.language = block.language;
      setButtonStatus(button, 'Run in Kitty', 'Execute this shell block in the configured Kitty window.', false);
      button.addEventListener('click', (event) => {
        if (CHATGPT && (!event.isTrusted || !button.isConnected)) return;
        // React may replace the block while leaving our sibling button in place.
        const target = button.previousElementSibling;
        if (!target?.matches(BLOCK_SELECTOR)) return;
        const current = eligibleCodeBlock(target);
        runCommand(button, current ? current.command : '');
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
            const error = new Error('Bridge returned invalid JSON (HTTP ' + response.status + ').');
            error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
            error.status = response.status;
            reject(error);
            return;
          }
          if (response.status < 200 || response.status >= 300) {
            // The bridge always answers {error: "<code>", message: "<text>"}. Anything else
            // (for example an object under "error") means another service owns this port.
            const foreign = payload && typeof payload.error === 'object' && payload.error !== null;
            const text = foreign
              ? 'Unexpected reply: the service on this port is not the Kitty bridge (HTTP ' + response.status + ').'
              : String((payload && (payload.message || payload.error)) || ('Bridge HTTP ' + response.status));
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
          const error = new Error('Cannot connect to the local bridge. Check its systemd user service.');
          error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
          error.status = 0;
          reject(error);
        },
        ontimeout: () => {
          const error = new Error('Local bridge request timed out.');
          error.uncertain = options.method === 'POST' && options.url.endsWith('/api/run');
          error.status = 0;
          reject(error);
        },
      });
    });
  }

  function authenticatedRequest(method, path, body) {
    const token = String(GM_getValue(TOKEN_KEY, '') || '').trim();
    if (token.length < 40) throw new Error('Configure the Kitty bridge token in Violentmonkey first.');
    const url = bridgeBaseUrl() + path;
    const options = {
      method,
      url,
      headers: { Authorization: 'Bearer ' + token },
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
      input.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: text,
      }));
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
    input.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text,
    }));
    return true;
  }

  function formatResult(command, result) {
    const output = String(result.output || '');
    const body = output
      ? output + (output.endsWith('\n') ? '' : '\n')
      : '(no output)\n';
    return '--- Kitty command output ---\n'
      + '$ ' + command + '\n'
      + body
      + 'Exit code: ' + result.exit_code + '\n'
      + (result.output_truncated ? '[Output was truncated by the local bridge limit]\n' : '')
      + '--- End command output ---';
  }

  const TERMINAL_LABELS = {
    aborted: 'Interrupted — check Kitty',
    lost: 'Runner lost — check Kitty',
    released: 'Released — check Kitty',
  };

  async function pollJob(button, jobId, command, startedAt, originalPath) {
    while (Date.now() - startedAt < MAX_POLL_MS) {
      let job;
      try {
        job = await authenticatedRequest('GET', '/api/jobs/' + encodeURIComponent(jobId));
      } catch (error) {
        // Only transport failures are worth retrying. A definite answer from the bridge is final.
        if (error && error.status === 404) {
          setButtonStatus(button, 'Job unknown to bridge', 'The bridge no longer knows this job (restarted, released or expired). Output was not recovered. Check the Kitty window before rerunning.', false);
          return;
        }
        if (error && (error.status === 401 || error.status === 403)) {
          setButtonStatus(button, 'Bridge authentication failed', String(error.message || 'Token rejected.') + ' Reconfigure the token in the Violentmonkey menu.', false);
          return;
        }
        setButtonStatus(button, 'Reconnecting to Kitty bridge…', 'The command was already submitted. Waiting for the bridge to reconnect; it will not be sent again.', true);
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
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
              // The bridge answered definitively; retrying cannot change the outcome. The Runner
              // is free either way and the bridge drops unacknowledged results by itself.
              break;
            }
            setButtonStatus(button, 'Output added (reconnecting)…', 'Output is already in the draft. Waiting for the bridge to confirm acknowledgement.', true);
            await new Promise((resolve) => window.setTimeout(resolve, 1000));
          }
        }
        const suffix = job.exit_code === 0 ? 'success' : 'exit ' + job.exit_code;
        setButtonStatus(button, 'Run in Kitty', 'Last command completed: ' + suffix + '. Output was added to the draft; Send was not clicked.', false);
        return;
      }
      if (TERMINAL_LABELS[job.status]) {
        setButtonStatus(
          button,
          TERMINAL_LABELS[job.status],
          String(job.error || job.status) + ' The Runner is free. Output was not inserted; check the Kitty window before rerunning.',
          false
        );
        return;
      }
      if (job.status === 'error') {
        setButtonStatus(button, 'Kitty error', job.error || 'Kitty execution failed.', false);
        return;
      }
      if (job.status === 'uncertain') {
        setButtonStatus(button, 'Execution uncertain…', job.error || 'Do not retry until the Runner shell is checked.', true);
      } else {
        setButtonStatus(button, 'Running in Kitty…', 'Waiting for Kitty’s unique completion marker.', true);
      }
      await new Promise((resolve) => window.setTimeout(resolve, 600));
    }
    setButtonStatus(button, 'Still running / uncertain', 'No completion result was received within 30 minutes. The bridge will not retry the command. Use the Violentmonkey menu "Release stuck Kitty job" if nothing is running.', false);
  }

  async function runCommand(button, command) {
    if (button.disabled || button.dataset.running === 'true') return;
    if (!command.trim()) {
      setButtonStatus(button, 'No shell command', 'Wait for a complete, eligible shell block before trying again.', false);
      return;
    }
    button.dataset.running = 'true';
    setButtonStatus(button, 'Starting in Kitty…', 'Submitting this command once. Do not click again.', true);
    const originalPath = location.pathname + location.search;
    const startedAt = Date.now();

    let submitted = false;
    try {
      const response = await authenticatedRequest('POST', '/api/run', { command });
      submitted = true;
      if (!response.job_id) {
        const error = new Error('Bridge accepted the request but did not return a job ID. Check the bridge state before retrying.');
        error.uncertain = true;
        throw error;
      }
      setButtonStatus(button, 'Running in Kitty…', 'Command was sent once. Waiting for its completion marker.', true);
      await pollJob(button, response.job_id, command, startedAt, originalPath);
    } catch (error) {
      const uncertain = submitted || !!(error && error.uncertain);
      let label = uncertain ? 'Execution outcome uncertain — check Kitty' : 'Kitty runner error';
      if (!uncertain && error && error.code === 'runner_busy') label = 'Runner busy';
      if (!uncertain && error && error.code === 'shell_busy') label = 'Shell not at prompt';
      setButtonStatus(
        button,
        label,
        String(error && error.message || error) + (uncertain ? ' Do not retry this command until the Runner shell has been checked.' : ''),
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
