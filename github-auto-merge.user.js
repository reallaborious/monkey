// ==UserScript==
// @name         GitHub: Auto Merge 2.0.0
// @namespace    local.github-auto-merge
// @version      2.0.0
// @description  Adds an "Auto merge" button next to "Merge status" on a pull request. One click: opens the merge panel, clicks the merge button and confirms the merge: at once if the commit message is filled, otherwise as soon as it appears.
// @author       reallaborious
// @match        https://github.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMyNDI5MmYiLz48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48Y2lyY2xlIGN4PSIyMCIgY3k9IjE4IiByPSI1Ii8+PGNpcmNsZSBjeD0iMjAiIGN5PSI0NiIgcj0iNSIvPjxjaXJjbGUgY3g9IjQ0IiBjeT0iNDYiIHI9IjUiLz48cGF0aCBkPSJNMjAgMjN2MTgiLz48cGF0aCBkPSJNNDQgNDFWMjhhNiA2IDAgMCAwLTYtNkgzMCIvPjxwYXRoIGQ9Ik0zMyAxOGwtNCA0IDQgNCIvPjwvZz48cGF0aCBkPSJNNTAgN2wyIDUgNSAyLTUgMi0yIDUtMi01LTUtMiA1LTJ6IiBmaWxsPSIjYTM3MWY3Ii8+PC9zdmc+
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // ---- settings ----
  const OPEN_ATTEMPTS = 3;          // clicks on "Merge status" / the merge button (a click before hydration is ignored)
  const OPEN_WAIT_MS = 4000;        // wait for the result of one such click
  const MERGE_READY_MS = 20000;     // wait for the merge button to appear and become enabled
  const MESSAGE_TIMEOUT_MS = 30000; // wait for the commit message (usually 2-10 s)
  const RESULT_TIMEOUT_MS = 30000;  // wait for GitHub to report the PR as merged
  const POLL_MS = 1500;             // safety net: re-run the button check without DOM changes
  const BTN_CLASS = 'gh-auto-merge-btn';
  const LABEL = 'Auto merge';
  const LOG = '[auto-merge]';

  const STATUS_SEL = 'button[data-telemetry-action="pull_requests.merge.view_status"]';
  const MERGEBOX_SEL = '[data-testid="mergebox-border-container"], .partial-pull-merging-analytics-js';
  // exact labels only: "Enable auto-merge", "... (bypass rules)" and the like are never clicked
  const MERGE_RE = /^(merge pull request|squash and merge|rebase and merge)$/i;
  const CONFIRM_RE = /^confirm (merge|squash and merge|rebase and merge)$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const isEnabled = (b) =>
    !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.getAttribute('data-loading') !== 'true';

  const prPath = () => {
    const m = location.pathname.match(/^\/[^/]+\/[^/]+\/pull\/\d+/);
    return m ? m[0] : null;
  };

  // ---- toast ----
  function notify(msg, ok) {
    console[ok ? 'info' : 'warn'](LOG, msg);
    const d = document.createElement('div');
    d.className = 'gh-auto-merge-toast';
    d.textContent = LABEL + ': ' + msg;
    Object.assign(d.style, {
      position: 'fixed', left: '16px', bottom: '96px', zIndex: '2147483647', maxWidth: '360px',
      padding: '8px 12px', borderRadius: '6px', font: '13px/1.4 system-ui, sans-serif',
      color: '#fff', background: ok ? '#1a6b2c' : '#8b1a1a', boxShadow: '0 2px 8px rgba(0,0,0,.4)',
    });
    document.documentElement.appendChild(d);
    setTimeout(() => d.remove(), 7000);
  }

  // ---- button ----
  let running = false;
  let status = LABEL;

  function paint(b) {
    if (b.textContent !== status) b.textContent = status; // write only on change: the observer watches the DOM
    if (b.disabled !== running) b.disabled = running;
  }

  function setStatus(text) {
    status = text;
    document.querySelectorAll('.' + BTN_CLASS).forEach(paint);
  }

  function makeButton() {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = BTN_CLASS + ' btn btn-primary';
    b.title = 'Merge this pull request with the generated commit message';
    b.style.cssText = 'white-space:nowrap';
    b.addEventListener('click', run);
    return b;
  }

  // One button before every "Merge status" button (the page can have a second one in the sticky header).
  function ensureButtons() {
    const anchors = prPath() ? [...document.querySelectorAll(STATUS_SEL)] : [];
    const wanted = new Set();
    for (const anchor of anchors) {
      let b = anchor.previousElementSibling;
      if (!b || !b.classList.contains(BTN_CLASS)) {
        b = makeButton();
        anchor.before(b);
      }
      wanted.add(b);
      paint(b);
    }
    document.querySelectorAll('.' + BTN_CLASS).forEach((b) => { if (!wanted.has(b)) b.remove(); });
  }

  // ---- merge panel ----
  // The side dialog opened by "Merge status", otherwise the merge box embedded in the page.
  function mergeRoots() {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(
      (d) => visible(d) && (d.querySelector(MERGEBOX_SEL) || /merge status/i.test(d.textContent))
    );
    return dialogs.length ? dialogs : [...document.querySelectorAll(MERGEBOX_SEL)].filter(visible);
  }

  function findButton(re) {
    for (const root of mergeRoots()) {
      const b = [...root.querySelectorAll('button')].find((el) => visible(el) && re.test(norm(el.textContent)));
      if (b) return { root, button: b };
    }
    return null;
  }

  function readTitle(root) {
    const label = [...root.querySelectorAll('label')].find((l) => /^commit (message|header|title)$/i.test(norm(l.textContent)));
    const field = (label && document.getElementById(label.htmlFor)) || root.querySelector('input[type="text"]');
    return { field, text: field ? field.value.trim() : '' };
  }

  // ---- flow ----
  class Stop extends Error {}

  // Polls fn until it returns a truthy value. Aborts as soon as the user leaves the pull request.
  async function waitFor(fn, timeout, pr, interval = 200) {
    const end = Date.now() + timeout;
    for (;;) {
      if (prPath() !== pr) throw new Stop('cancelled: the page changed.');
      const v = fn();
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(interval);
    }
  }

  const findConfirm = () => findButton(CONFIRM_RE);

  async function openPanel(pr) {
    const ready = () => findConfirm() || findButton(MERGE_RE);
    for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt++) {
      if (ready()) return;
      const toggle = [...document.querySelectorAll(STATUS_SEL)].find(visible);
      // aria-expanded="true" means the panel is open or still loading: a second click would close it
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true' && !document.querySelector('[role="dialog"]')) {
        toggle.click();
      }
      if (await waitFor(ready, OPEN_WAIT_MS, pr)) return;
    }
    // the panel may be open with its content still loading
    if (!(await waitFor(ready, MERGE_READY_MS, pr))) {
      throw new Stop('no merge button found (draft, conflicts, blocked or already merged?).');
    }
  }

  async function openForm(pr) {
    for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt++) {
      const found = await waitFor(() => {
        const c = findConfirm();
        if (c) return c;
        const m = findButton(MERGE_RE);
        return m && isEnabled(m.button) ? m : null;
      }, MERGE_READY_MS, pr);
      if (!found) throw new Stop('the merge button is disabled; the pull request cannot be merged now.');
      if (CONFIRM_RE.test(norm(found.button.textContent))) return;
      assertMergeAllowed(pr);
      found.button.click();
      if (await waitFor(findConfirm, OPEN_WAIT_MS, pr)) return;
    }
    throw new Stop('the confirmation form did not open.');
  }

  // Confirms at once if the commit message is already filled in. Otherwise scrolls to the empty field and waits for
  // the text to appear. Closing the panel or pressing "Cancel" while waiting cancels the merge.
  async function waitForMessage(pr) {
    let scrolled = false;
    const found = await waitFor(() => {
      const c = findConfirm();
      if (!c) throw new Stop('cancelled: the confirmation form was closed.');
      const rebase = /rebase/i.test(c.button.textContent); // "Rebase and merge" has no commit message
      const { field, text } = readTitle(c.root);
      if (!rebase && !text) {
        if (field && !scrolled) {
          scrolled = true;
          field.scrollIntoView({ block: 'center' });
          setStatus('Waiting for message…');
        }
        return null;
      }
      return isEnabled(c.button) ? c : null;
    }, MESSAGE_TIMEOUT_MS, pr, 100);
    if (!found) throw new Stop('no commit message appeared in time; merge not confirmed.');
    return found;
  }

  const isMerged = () =>
    !!document.querySelector('[data-component="StateLabel"][data-status="pullMerged"]') ||
    mergeRoots().some((r) => /successfully merged/i.test(r.textContent));

  async function run() {
    if (running) return;
    const pr = prPath();
    if (!pr) return;
    running = true;
    try {
      assertMergeAllowed(pr);
      setStatus('Opening…');
      await openPanel(pr);
      await openForm(pr);
      const { button } = await waitForMessage(pr);
      assertMergeAllowed(pr);
      setStatus('Merging…');
      button.click(); // exactly once, never retried
      if (await waitFor(isMerged, RESULT_TIMEOUT_MS, pr)) notify('merged.', true);
      else notify('merge confirmed, but the result is unknown. Check the pull request.');
    } catch (e) {
      if (!(e instanceof Stop)) console.error(LOG, e);
      notify(String((e && e.message) || e));
    } finally {
      running = false;
      setStatus(LABEL);
    }
  }


  // ---- merge safety guard ----
  // Keep this in Auto Merge so native GitHub controls and the custom button share one
  // source of truth. A final check is repeated immediately before either merge click.
  const GUARD_BLOCKED_CLASS = 'gh-auto-merge-blocked';
  const GUARD_NOTICE_ID = 'gh-auto-merge-guard-notice';
  const GUARD_ACTION_SELECTOR = 'button, [role="button"], [role="menuitem"], a';
  const GUARD_CHECK_ROOT_SELECTOR = [
    '[data-testid*="check-run" i]',
    '[data-testid*="check-suite" i]',
    '[data-testid*="check-row" i]',
    '[data-testid*="check-status" i]',
    '[data-testid*="checks-status" i]',
    '[data-testid*="status-check" i]',
    '[data-testid*="required-check" i]',
    '[class*="check-run" i]',
    '[class*="check-suite" i]',
    '[class*="CheckRun" i]',
    '[class*="checks-status" i]',
    '[class*="mergebox" i]',
    '[class*="merge-status" i]',
    'button[data-telemetry-action="pull_requests.merge.view_status"]',
  ].join(',');
  const GUARD_CHECK_ROW_SELECTOR = 'li, [role="row"], ' + GUARD_CHECK_ROOT_SELECTOR;
  const GUARD_COMMENT_SELECTOR = [
    '.timeline-comment',
    '.js-comment-container',
    '.comment-body',
    '.js-comment',
    '[data-testid*="comment" i]',
    '[class*="comment-container" i]',
  ].join(',');
  const GUARD_STATUS_VALUE_SELECTOR = [
    '[data-conclusion]',
    '[data-status]',
    '[data-state]',
    '[data-testid*="status" i]',
    '[data-testid*="conclusion" i]',
    '[aria-label]',
    '[title]',
    '[class*="color-fg-danger" i]',
    '[class*="color-fg-attention" i]',
    '[class*="octicon-x" i]',
    '[class*="octicon-clock" i]',
  ].join(',');
  const GUARD_NO_FAILURE_RE = /\bno failing checks\b|\bno checks have failed\b|\bno failures\b/i;
  const GUARD_SUMMARY_FAILURE_RE = /\b(?:checks?|jobs?|workflows?)\s+(?:have\s+)?(?:failed|failing|were not successful|are not successful)\b|\bsome checks were not successful\b|\b\d+\s+(?:checks?\s+)?(?:failed|failing)\b|\bnot successful\b/i;
  const GUARD_PENDING_RE = /\b(?:pending|in progress|queued|waiting|requested|expected|checking|not started|incomplete|not completed|not yet completed|have not completed|has not completed|haven't completed|hasn't completed|not been reported)\b/i;
  const GUARD_FAILED_VALUES = new Set([
    'failure', 'failed', 'error', 'timed out', 'timeout',
    'action required', 'startup failure',
  ]);
  const GUARD_NON_BLOCKING_VALUES = new Set([
    'cancelled', 'canceled', 'success', 'successful', 'neutral', 'skipped',
  ]);
  const GUARD_PENDING_VALUES = new Set([
    'pending', 'in progress', 'in_progress', 'queued', 'waiting',
    'requested', 'expected', 'checking', 'not started',
  ]);
  const GUARD_MERGE_LABELS = [
    /^merge pull request\b/i,
    /^squash and merge\b/i,
    /^rebase and merge\b/i,
    /^confirm (?:merge|squash and merge|rebase and merge)\b/i,
    /^enable auto-merge\b/i,
    /^auto merge\b/i,
  ];
  const guardedOriginals = new WeakMap();
  let mergeGuardState = { blocked: false, kind: '', reason: '' };

  function guardLabelMatches(value) {
    const text = norm(value);
    return !!text && GUARD_MERGE_LABELS.some((re) => re.test(text));
  }

  function isGuardedMergeAction(el) {
    if (!el || !el.matches || !el.matches(GUARD_ACTION_SELECTOR)) return false;
    if (el.classList && el.classList.contains(BTN_CLASS)) return true;

    const testId = norm(el.getAttribute('data-testid'));
    if (/(?:^|[-_])(?:merge|merge-pull-request|squash-and-merge|rebase-and-merge|confirm-merge|enable-auto-merge)(?:-button)?$/i.test(testId)) {
      return true;
    }
    const telemetry = norm(el.getAttribute('data-telemetry-action'));
    if (/pull_requests\.merge\.(?:merge|squash|rebase|confirm|enable_auto_merge)/i.test(telemetry)) return true;

    return [
      el.innerText,
      el.textContent,
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      testId,
    ].some(guardLabelMatches);
  }

  function classifyGuardStatusValue(value) {
    const text = norm(value).toLowerCase().replace(/[_-]+/g, ' ');
    if (GUARD_FAILED_VALUES.has(text)) return 'failed';
    if (GUARD_PENDING_VALUES.has(text)) return 'pending';
    if (GUARD_NON_BLOCKING_VALUES.has(text)) return 'neutral';
    return '';
  }

  function classifyGuardClassState(el) {
    if (!el.classList) return '';
    const classes = [...el.classList].map((value) => value.toLowerCase());
    if (classes.some((value) =>
      value === 'color-fg-danger' ||
      value === 'octicon-x' ||
      value === 'octicon-x-circle' ||
      value === 'octicon-x-circle-fill' ||
      /^(?:check|status|state)[-_](?:failure|failed|error)$/.test(value)
    )) return 'failed';
    if (classes.some((value) =>
      value === 'color-fg-attention' ||
      value === 'octicon-clock' ||
      /^(?:check|status|state)[-_](?:pending|queued|in[_-]?progress)$/.test(value)
    )) return 'pending';
    return '';
  }

  function classifyGuardSummary(el) {
    const value = norm(
      typeof el.innerText === 'string' && el.innerText
        ? el.innerText
        : el.textContent
    );
    if (!value) return '';
    const withoutNoFailure = value.replace(GUARD_NO_FAILURE_RE, ' ');
    if (GUARD_SUMMARY_FAILURE_RE.test(withoutNoFailure)) return 'failed';
    if (GUARD_PENDING_RE.test(withoutNoFailure)) return 'pending';
    return '';
  }

  function isGuardSummaryNode(el) {
    return el.matches(
      '[data-testid*="checks-status" i], [data-testid*="merge-status" i], ' +
      '[class*="checks-status" i], [class*="mergebox" i], [class*="merge-status" i], ' +
      'button[data-telemetry-action="pull_requests.merge.view_status"]'
    );
  }

  // Read status fields and status summaries, never arbitrary PR discussion text.
  function classifyGuardCheckNode(el) {
    if (isGuardSummaryNode(el)) {
      const summary = classifyGuardSummary(el);
      if (summary) return summary;
    }

    const candidates = [el, ...el.querySelectorAll(GUARD_STATUS_VALUE_SELECTOR + ', *')];
    const explicitStates = new Set();
    for (const candidate of candidates) {
      for (const attr of ['data-conclusion', 'data-status', 'data-state', 'aria-label', 'title']) {
        const state = classifyGuardStatusValue(candidate.getAttribute(attr));
        if (state) explicitStates.add(state);
      }
      if (candidate.children.length === 0) {
        const textState = classifyGuardStatusValue(candidate.textContent);
        if (textState) explicitStates.add(textState);
      }
    }

    // Terminal cancellation/skip values override decorative failure-looking icons.
    if (explicitStates.has('failed')) return 'failed';
    if (explicitStates.has('pending')) return 'pending';
    if (explicitStates.has('neutral')) return '';

    for (const candidate of candidates) {
      const classState = classifyGuardClassState(candidate);
      if (classState) return classState;
    }
    return '';
  }

  function guardCheckNodes() {
    const nodes = new Set(document.querySelectorAll(GUARD_CHECK_ROOT_SELECTOR));
    for (const link of document.querySelectorAll(
      'a[href*="/actions/runs/"], a[href*="/check-runs/"], a[href*="check_run_id="], a[href*="check_suite_focus="]'
    )) {
      if (link.closest(GUARD_COMMENT_SELECTOR)) continue;
      const row = link.closest(GUARD_CHECK_ROW_SELECTOR);
      if (row) nodes.add(row);
    }
    return nodes;
  }

  function readMergeGuardState() {
    let hasPending = false;
    for (const node of guardCheckNodes()) {
      const kind = classifyGuardCheckNode(node);
      if (kind === 'failed') {
        return {
          blocked: true,
          kind: 'failed',
          reason: 'At least one check has failed. Fix it before merging.',
        };
      }
      if (kind === 'pending') hasPending = true;
    }

    if (hasPending) {
      return {
        blocked: true,
        kind: 'pending',
        reason: 'At least one check is queued or still running. Wait for all checks to finish.',
      };
    }
    return { blocked: false, kind: '', reason: '' };
  }

  function installMergeGuardStyle() {
    if (document.getElementById('gh-auto-merge-guard-style')) return;
    const style = document.createElement('style');
    style.id = 'gh-auto-merge-guard-style';
    style.textContent =
      '.' + GUARD_BLOCKED_CLASS + '{opacity:.48!important;filter:grayscale(.8)!important;cursor:not-allowed!important;}' +
      '#' + GUARD_NOTICE_ID + '{position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;' +
      'max-width:min(440px,calc(100vw - 32px))!important;padding:10px 14px!important;border:1px solid #b45309!important;' +
      'border-radius:8px!important;background:#451a03!important;color:#fff7ed!important;' +
      'box-shadow:0 4px 18px rgba(0,0,0,.3)!important;font:13px/1.45 system-ui,sans-serif!important;}' +
      '#' + GUARD_NOTICE_ID + '[data-kind="failed"]{border-color:#dc2626!important;background:#450a0a!important;color:#fef2f2!important;}';
    (document.head || document.documentElement).appendChild(style);
  }

  function setMergeActionBlocked(el, blocked, reason) {
    if (blocked) {
      if (!guardedOriginals.has(el)) {
        guardedOriginals.set(el, {
          ariaDisabled: el.getAttribute('aria-disabled'),
          title: el.getAttribute('title'),
        });
      }
      if (!el.classList.contains(GUARD_BLOCKED_CLASS)) el.classList.add(GUARD_BLOCKED_CLASS);
      if (el.getAttribute('data-gh-auto-merge-blocked') !== 'true') {
        el.setAttribute('data-gh-auto-merge-blocked', 'true');
      }
      if (el.getAttribute('aria-disabled') !== 'true') el.setAttribute('aria-disabled', 'true');
      const title = 'Blocked by Auto Merge: ' + reason;
      if (el.getAttribute('title') !== title) el.setAttribute('title', title);
      return;
    }

    const original = guardedOriginals.get(el);
    if (!original) return;
    el.classList.remove(GUARD_BLOCKED_CLASS);
    el.removeAttribute('data-gh-auto-merge-blocked');
    if (original.ariaDisabled === null) el.removeAttribute('aria-disabled');
    else el.setAttribute('aria-disabled', original.ariaDisabled);
    if (original.title === null) el.removeAttribute('title');
    else el.setAttribute('title', original.title);
    guardedOriginals.delete(el);
  }

  function ensureMergeGuardNotice(reason, kind) {
    let notice = document.getElementById(GUARD_NOTICE_ID);
    if (!notice) {
      notice = document.createElement('div');
      notice.id = GUARD_NOTICE_ID;
      notice.setAttribute('role', 'alert');
      document.documentElement.appendChild(notice);
    }
    const message = 'Merge blocked: ' + reason;
    if (notice.textContent !== message) notice.textContent = message;
    if (notice.getAttribute('data-kind') !== kind) notice.setAttribute('data-kind', kind);
  }

  function restoreGuardedMergeActions() {
    for (const el of document.querySelectorAll('[data-gh-auto-merge-blocked="true"]')) {
      setMergeActionBlocked(el, false, '');
    }
    const notice = document.getElementById(GUARD_NOTICE_ID);
    if (notice) notice.remove();
  }

  function refreshMergeGuard() {
    if (!prPath()) {
      restoreGuardedMergeActions();
      mergeGuardState = { blocked: false, kind: '', reason: '' };
      return;
    }

    installMergeGuardStyle();
    mergeGuardState = readMergeGuardState();
    const actions = [...document.querySelectorAll(GUARD_ACTION_SELECTOR)].filter(isGuardedMergeAction);
    const actionSet = new Set(actions);
    for (const el of document.querySelectorAll('[data-gh-auto-merge-blocked="true"]')) {
      if (!actionSet.has(el)) setMergeActionBlocked(el, false, '');
    }
    for (const el of actions) setMergeActionBlocked(el, mergeGuardState.blocked, mergeGuardState.reason);
    if (mergeGuardState.blocked) {
      ensureMergeGuardNotice(mergeGuardState.reason, mergeGuardState.kind);
    } else {
      const notice = document.getElementById(GUARD_NOTICE_ID);
      if (notice) notice.remove();
    }
  }

  function assertMergeAllowed(pr) {
    if (prPath() !== pr) throw new Stop('cancelled: the page changed.');
    refreshMergeGuard();
    if (mergeGuardState.blocked) throw new Stop(mergeGuardState.reason);
  }

  function actionFromGuardTarget(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const action = target.closest(GUARD_ACTION_SELECTOR);
    return isGuardedMergeAction(action) ? action : null;
  }

  function blockMergeAction(event) {
    if (!prPath()) return;
    const action = actionFromGuardTarget(event.target);
    if (!action) return;

    // Re-read synchronously so a newly-rendered failing check cannot leave a click-through window.
    refreshMergeGuard();
    if (!mergeGuardState.blocked) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    console.warn(LOG, mergeGuardState.reason);
    ensureMergeGuardNotice(mergeGuardState.reason, mergeGuardState.kind);
  }

  document.addEventListener('click', blockMergeAction, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') blockMergeAction(event);
  }, true);

  // ---- driver ----
  // Throttle, not debounce: some PR tabs mutate constantly and would starve a debounced tick.
  let timer = 0;
  const schedule = () => {
    if (!timer) timer = setTimeout(() => {
      timer = 0;
      ensureButtons();
      refreshMergeGuard();
    }, 250);
  };

  // GitHub's React header drops foreign nodes on re-render: put the button back at once (before the next paint).
  // Capped so that a page removing it on every mutation cannot turn this into a synchronous loop.
  let burst = 0;
  let burstStart = 0;
  new MutationObserver(() => {
    // jsdom can deliver a queued mutation after window.close() has torn down its document.
    const pageDocument = typeof document === 'undefined' ? null : document;
    if (!pageDocument?.documentElement) return;

    const missing = [...pageDocument.querySelectorAll(STATUS_SEL)].some(
      (a) => !a.previousElementSibling?.classList.contains(BTN_CLASS)
    );
    if (missing) {
      const now = Date.now();
      if (now - burstStart > 1000) { burstStart = now; burst = 0; }
      if (++burst <= 20) { ensureButtons(); refreshMergeGuard(); return; }
    }
    schedule();
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-label', 'title', 'class', 'data-status', 'data-state', 'data-conclusion', 'data-testid', 'href'],
  });
  for (const ev of ['turbo:load', 'turbo:render', 'pjax:end']) document.addEventListener(ev, schedule);
  window.addEventListener('popstate', schedule);
  setInterval(schedule, POLL_MS);
  ensureButtons();
  refreshMergeGuard();
})();
