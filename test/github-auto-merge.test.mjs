import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const code = readScript('github-auto-merge.user.js');
const wait = (ms = 350) => new Promise((resolve) => setTimeout(resolve, ms));

function run(path, markup = '') {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body>' + markup + '</body></html>',
    {
      url: 'https://github.com/reallaborious/monkey' + path,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    },
  );
  dom.window.eval(code);
  return dom;
}

const mergeControls = [
  '<button id="merge">Merge pull request</button>',
  '<button id="squash">Squash and merge</button>',
  '<button id="rebase">Rebase and merge</button>',
  '<button id="confirm">Confirm merge</button>',
  '<button id="auto-enable">Enable auto-merge</button>',
].join('');

test('failed check blocks every native and custom merge control', () => {
  const dom = run(
    '/pull/63',
    '<button data-telemetry-action="pull_requests.merge.view_status">Merge status</button>' +
      '<div data-testid="checks-status-summary">Some checks were not successful</div>' + mergeControls,
  );
  try {
    for (const id of ['merge', 'squash', 'rebase', 'confirm', 'auto-enable']) {
      const button = dom.window.document.getElementById(id);
      assert.equal(button.getAttribute('aria-disabled'), 'true', id + ' should be blocked');
      assert.equal(button.getAttribute('data-gh-auto-merge-blocked'), 'true', id);
      assert.ok(button.classList.contains('gh-auto-merge-blocked'), id + ' should be visibly disabled');
    }
    const autoMergeButton = dom.window.document.querySelector('.gh-auto-merge-btn');
    assert.ok(autoMergeButton, 'Auto Merge should insert its own button next to Merge status');
    assert.equal(autoMergeButton.getAttribute('aria-disabled'), 'true', 'custom Auto Merge should be blocked');
    assert.equal(autoMergeButton.getAttribute('data-gh-auto-merge-blocked'), 'true');
    assert.ok(autoMergeButton.classList.contains('gh-auto-merge-blocked'));
    assert.match(
      dom.window.document.getElementById('gh-auto-merge-guard-notice').textContent,
      /at least one check has failed/i,
    );
  } finally {
    dom.window.close();
  }
});

test('click on custom Auto Merge is stopped before its own handler runs', () => {
  const dom = run(
    '/pull/63',
    '<button data-telemetry-action="pull_requests.merge.view_status">Merge status</button>' +
      '<div data-testid="check-run-row"><span>Copilot review</span><span data-testid="check-status">Failure</span></div>',
  );
  try {
    const button = dom.window.document.querySelector('.gh-auto-merge-btn');
    assert.ok(button, 'Auto Merge should insert its own button next to Merge status');
    let handled = false;
    button.addEventListener('click', () => { handled = true; });
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    button.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(handled, false);
  } finally {
    dom.window.close();
  }
});

test('queued or running checks block merging before they finish', async () => {
  const dom = run('/pull/63', '<button id="merge">Merge pull request</button>');
  try {
    const row = dom.window.document.createElement('div');
    row.setAttribute('data-testid', 'check-run-row');
    row.innerHTML = '<span>Copilot review</span><span data-testid="check-status">In progress</span>';
    dom.window.document.body.appendChild(row);
    await wait();
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), 'true');

    row.querySelector('[data-testid="check-status"]').textContent = 'Success';
    await wait();
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), null);
    assert.equal(dom.window.document.getElementById('gh-auto-merge-guard-notice'), null);
  } finally {
    dom.window.close();
  }
});

test('a pending check is still detected when the summary also says there are no failures', () => {
  const dom = run(
    '/pull/63',
    '<div data-testid="checks-status-summary">No failures; 1 pending</div>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), 'true');
    assert.match(dom.window.document.getElementById('gh-auto-merge-guard-notice').textContent, /queued or still running/i);
  } finally {
    dom.window.close();
  }
});

test('failed state in an Actions check row blocks merging', () => {
  const dom = run(
    '/pull/63',
    '<div class="check-run"><a href="/reallaborious/monkey/actions/runs/123">Build</a><span data-testid="check-status">Failure</span></div>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), 'true');
  } finally {
    dom.window.close();
  }
});

test('a successful check named Error handling does not block merging', () => {
  const dom = run(
    '/pull/63',
    '<div class="check-run">' +
      '<span>Error handling</span>' +
      '<span data-testid="check-status">Success</span>' +
      '</div><button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), null);
    assert.equal(dom.window.document.getElementById('gh-auto-merge-guard-notice'), null);
  } finally {
    dom.window.close();
  }
});

test('a PR comment linking to a failed Actions run is not treated as a failed check', () => {
  const dom = run(
    '/pull/63',
    '<li class="timeline-comment">' +
      '<a href="/reallaborious/monkey/actions/runs/123">The previous run failed; see Actions</a>' +
      '</li><button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), null);
    assert.equal(dom.window.document.getElementById('gh-auto-merge-guard-notice'), null);
  } finally {
    dom.window.close();
  }
});

test('cancelled checks do not block merging, even with failure-looking icons', () => {
  const dom = run(
    '/pull/63',
    '<div data-testid="check-run-row" data-conclusion="cancelled">' +
      '<span>Optional deployment</span><span class="octicon-x"></span>' +
      '</div>' +
      '<div data-testid="check-run-row">' +
      '<span>Optional notification</span><span data-testid="check-status">Canceled</span>' +
      '</div>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    const button = dom.window.document.getElementById('merge');
    assert.equal(button.getAttribute('aria-disabled'), null);
    assert.equal(button.classList.contains('gh-auto-merge-blocked'), false);
    assert.equal(dom.window.document.getElementById('gh-auto-merge-guard-notice'), null);
  } finally {
    dom.window.close();
  }
});

test('successful and intentionally skipped checks do not block merging', () => {
  const dom = run(
    '/pull/63',
    '<div data-testid="checks-status-summary">All checks have completed</div>' +
      '<div data-testid="check-run-row"><span>test</span><span data-testid="check-status">Success</span></div>' +
      '<div data-testid="check-run-row"><span>Copilot review</span><span data-testid="check-status">Success</span></div>' +
      '<div data-testid="check-run-row"><span>autosync</span><span data-testid="check-status">Skipped</span></div>' +
      '<button id="merge" aria-disabled="false" title="GitHub merge button">Merge pull request</button>',
  );
  try {
    const button = dom.window.document.getElementById('merge');
    assert.equal(button.getAttribute('aria-disabled'), 'false');
    assert.equal(button.getAttribute('title'), 'GitHub merge button');
    assert.equal(button.classList.contains('gh-auto-merge-blocked'), false);
    assert.equal(dom.window.document.getElementById('gh-auto-merge-guard-notice'), null);
  } finally {
    dom.window.close();
  }
});

test('failure wording in a PR comment does not block merging', () => {
  const dom = run(
    '/pull/63',
    '<div class="comment-body">The previous test failed, but this PR fixes it.</div>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), null);
  } finally {
    dom.window.close();
  }
});

test('only pull-request pages are guarded', () => {
  const dom = run(
    '/issues/63',
    '<div data-testid="checks-status-summary">Some checks were not successful</div>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), null);
  } finally {
    dom.window.close();
  }
});


test('Auto Merge inserts its own button and blocks it when the Merge status summary reports failure', () => {
  const dom = run(
    '/pull/63',
    '<div data-testid="checks-status-summary">Some checks were not successful</div>' +
      '<button data-telemetry-action="pull_requests.merge.view_status">Merge status</button>',
  );
  try {
    const button = dom.window.document.querySelector('.gh-auto-merge-btn');
    assert.ok(button, 'Auto Merge button should be inserted next to Merge status');
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    assert.equal(button.getAttribute('data-gh-auto-merge-blocked'), 'true');
    assert.match(
      dom.window.document.getElementById('gh-auto-merge-guard-notice').textContent,
      /at least one check has failed/i,
    );
  } finally {
    dom.window.close();
  }
});

test('the Merge status control itself is parsed as a status summary', () => {
  const dom = run(
    '/pull/63',
    '<button data-telemetry-action="pull_requests.merge.view_status">Merge status: Some checks were not successful</button>' +
      '<button id="merge">Merge pull request</button>',
  );
  try {
    assert.equal(dom.window.document.getElementById('merge').getAttribute('aria-disabled'), 'true');
  } finally {
    dom.window.close();
  }
});
