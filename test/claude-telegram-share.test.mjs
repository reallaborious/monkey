import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const scriptPath = new URL('../claude-telegram-share.user.js', import.meta.url);
const script = readFileSync(fileURLToPath(scriptPath), 'utf8');

test('Claude file panels get a separate Download button that selects the native menu action', async () => {
  const dom = new JSDOM(`<!doctype html>
    <html><head></head><body>
      <section>
        <header>
          <span>report.txt</span>
          <div class="file-actions">
            <div class="copy-group">
              <button aria-label="Copy">Copy</button>
              <button aria-label="More actions" aria-haspopup="menu">More</button>
            </div>
          </div>
          <button aria-label="Close">×</button>
        </header>
      </section>
    </body></html>`, {
    url: 'https://claude.ai/chat/test',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const document = window.document;
  let downloads = 0;

  document.querySelector('[aria-haspopup="menu"]').addEventListener('click', () => {
    if (document.querySelector('[role="menu"]')) return;
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('button');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', 'Download');
    item.textContent = 'Download';
    item.addEventListener('click', () => { downloads++; });
    menu.append(item);
    document.body.append(menu);
  });

  try {
    window.eval(script);
    document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const header = document.querySelector('header');
    const download = header.querySelector('button[aria-label="Download file"]');
    const telegram = header.querySelector('button[aria-label="Share to Telegram"]');
    const copy = header.querySelector('button[aria-label="Copy"]');
    const menuTrigger = header.querySelector('[aria-haspopup="menu"]');

    assert.ok(telegram, 'existing Telegram action remains available');
    assert.ok(download, 'a direct Download button is added');
    assert.ok(copy, 'native Copy button remains available');
    assert.ok(menuTrigger.classList.contains('vm-tg-menu-trigger-hidden'), 'split dropdown arrow is hidden');
    assert.equal(window.getComputedStyle(menuTrigger).display, 'none', 'only separate Download and Copy actions are visible');
    assert.deepEqual(
      [...header.querySelectorAll(':scope > button.vm-tg-btn')].map((button) => button.textContent.trim()),
      ['Telegram', 'Download'],
      'the two custom actions are adjacent in the file header',
    );

    download.click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(downloads, 1, 'Download button selects the native Download menu item');
  } finally {
    window.close();
  }
});
