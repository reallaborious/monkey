// version: 1.0.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readScript } from '../scripts/lib.mjs';

const SOURCE = readScript('claude-quick-prompts.user.js');
const PROMPT = 'Continue what you were doing.';
const frame = () => new Promise((resolve) => setTimeout(resolve, 60));

// jsdom has no layout and no execCommand: both are stubbed, so this covers the script's logic only.
function setup(url, editorAttributes, draft) {
  const dom = new JSDOM('<!doctype html><body><main><form><div>'
    + `<div ${editorAttributes} contenteditable="true"><p>${draft}</p></div>`
    + '</div><button>Send</button></form></main></body>', { url, runScripts: 'outside-only' });
  const { window } = dom;
  const events = { submits: 0, keys: 0, typed: [] };
  window.HTMLElement.prototype.getClientRects = () => ({ length: 1 });
  window.requestAnimationFrame = (callback) => window.setTimeout(callback, 0);
  window.GM_addStyle = () => {};
  window.document.execCommand = (command, ui, value) => { events.typed.push([command, value]); return true; };
  window.document.addEventListener('submit', (event) => { event.preventDefault(); events.submits += 1; });
  window.document.addEventListener('keydown', () => { events.keys += 1; });
  window.eval(SOURCE);
  return { window, events, bars: () => window.document.querySelectorAll('[data-quick-prompts]') };
}

const SITES = [
  ['https://claude.ai/chat/a', 'data-testid="chat-input"'],
  ['https://chatgpt.com/c/a', 'id="prompt-textarea"'],
];

for (const [url, attributes] of SITES) {
  for (const [draft, expected] of [['', PROMPT], ['Fix it.', ' ' + PROMPT]]) {
    test(`${url}: appends to "${draft}" without sending`, async () => {
      const { window, events, bars } = setup(url, attributes, draft);
      bars()[0].querySelector('button').click();
      await frame();
      assert.deepEqual(events.typed, [['insertText', expected]]);
      assert.equal(events.submits, 0);
      assert.equal(events.keys, 0);
      window.close();
    });
  }

  test(`${url}: keeps one bar across composer re-rendering`, async () => {
    const { window, bars } = setup(url, attributes, '');
    const form = window.document.querySelector('form');
    form.replaceWith(form.cloneNode(true)); // clones the bar's surroundings, as a re-render would
    await frame();
    form.ownerDocument.querySelector('main').append(bars()[0].cloneNode(true)); // stray copy
    await frame();
    assert.equal(bars().length, 1);
    assert.ok(bars()[0].nextElementSibling.querySelector('[contenteditable]'));
    window.close();
  });
}
