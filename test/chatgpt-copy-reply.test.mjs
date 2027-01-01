import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const code = readScript('chatgpt-copy-reply.user.js');
const wait = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

// Message structure taken from an element copied from a real Dot chat.
const message = (side, body, actions = true) =>
  '<article class="message-row" data-dot-message="true" data-side="' + side + '">' +
  '<div class="message-content-stack"><div class="message-body"><div class="message-surface message-bubble-surface">' +
  '<div class="message-bubble"><div class="message-text"><div>' + body + '</div></div></div></div>' +
  (actions ? '<div class="message-inline-actions" data-markdown-copy="exclude"><button>Reply</button></div>' : '') +
  '</div></div></article>';

const inner = (html) => '<div class="message-bubble">' + html + '</div>';

function run(markup, path = '/dots/abc') {
  const dom = new JSDOM('<!doctype html><html><body><main><div id="list">' + markup + '</div></main></body></html>', {
    url: 'https://chatgpt.com' + path,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  // jsdom has no layout: replies take the left 400px of an 800px column, own messages the right.
  window.Element.prototype.getBoundingClientRect = function () {
    const side = this.closest('[data-side]')?.getAttribute('data-side');
    if (side === 'left') return { left: 0, width: 400 };
    if (side === 'right') return { left: 400, width: 400 };
    return { left: 0, width: 800 };
  };
  window.copied = [];
  window.GM_setClipboard = (text) => window.copied.push(text);
  window.GM_addStyle = () => {};
  window.eval(code);
  return dom;
}

const buttons = (dom) => dom.window.document.querySelectorAll('.vm-dot-copy');

test('one button per Dot reply, none on own messages, no duplicates after rescans', async () => {
  const dom = run(message('right', 'question') + message('left', inner('<p>a</p>') + inner('<p>b</p>')));
  try {
    assert.equal(buttons(dom).length, 1);
    assert.ok(buttons(dom)[0].parentElement.matches('[data-side="left"] .message-inline-actions'));
    assert.equal(buttons(dom)[0].nextElementSibling, null);
    dom.window.document.querySelector('[data-side="left"] .message-bubble').append('streamed');
    dom.window.document.getElementById('list').insertAdjacentHTML('beforeend', message('left', '<p>new</p>'));
    await wait();
    assert.equal(buttons(dom).length, 2);
  } finally {
    dom.window.close();
  }
});

test('no buttons outside /dots, and they go away after navigation', async () => {
  const other = run(message('left', '<p>a</p>'), '/c/abc');
  const dom = run(message('left', '<p>a</p>'));
  try {
    assert.equal(buttons(other).length, 0);
    assert.equal(buttons(dom).length, 1);
    dom.window.history.pushState({}, '', '/c/abc');
    dom.window.document.body.appendChild(dom.window.document.createElement('div'));
    await wait();
    assert.equal(buttons(dom).length, 0);
  } finally {
    other.window.close();
    dom.window.close();
  }
});

test('a scripted click copies nothing', () => {
  const dom = run(message('left', '<p>a</p>'));
  try {
    buttons(dom)[0].click();
    assert.deepEqual(dom.window.copied, []);
  } finally {
    dom.window.close();
  }
});

test('a reply gets its button when the action row appears', async () => {
  const dom = run(message('left', '<p>a</p>', false));
  try {
    assert.equal(buttons(dom).length, 0);
    dom.window.document.querySelector('.message-body')
      .insertAdjacentHTML('beforeend', '<div class="message-inline-actions"></div>');
    await wait();
    assert.equal(buttons(dom).length, 1);
  } finally {
    dom.window.close();
  }
});
