// ==UserScript==
// @name         Reverso: Kanji Readings 1.0
// @namespace    local.reverso.kanjireadings
// @version      1.0
// @description  Shows the reading in hiragana in brackets after each Japanese translation with kanji, and converts the romaji hints (tooltips, suggestions, transliteration) to hiragana.
// @author       reallaborious
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwYjVmYTUiLz48cGF0aCBkPSJNMTQgMjBoMjZhNiA2IDAgMCAxIDYgNnY4YTYgNiAwIDAgMS02IDZIMjhsLTkgOHYtOGgtNWE2IDYgMCAwIDEtNi02di04YTYgNiAwIDAgMSA2LTZ6IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyIC0yKSIgZmlsbD0iI2ZmZiIvPjxwYXRoIGQ9Ik0zOCAzOGgxMmE0IDQgMCAwIDEgNCA0djZhNCA0IDAgMCAxLTQgNGgtMXY2bC03LTZoLTRhNCA0IDAgMCAxLTQtNHYtNmE0IDQgMCAwIDEgNC00eiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoLTIgLTgpIiBmaWxsPSIjZmZmIiBmaWxsLW9wYWNpdHk9Ii42Ii8+PC9zdmc+
// @match        https://context.reverso.net/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // --- romaji (the test extracts this block, keep it free of DOM access)
    // Hepburn / Kunrei romaji -> hiragana. Returns null when the text is not romaji (e.g. transliterated Russian).
    const MAP = {};
    const VOWELS = 'aiueo';
    function row(consonant, kana) {
        for (let i = 0; i < 5; i++) MAP[consonant + VOWELS[i]] = kana[i];
    }
    row('', 'あいうえお');
    row('k', 'かきくけこ'); row('s', 'さしすせそ'); row('t', 'たちつてと'); row('n', 'なにぬねの');
    row('h', 'はひふへほ'); row('m', 'まみむめも'); row('r', 'らりるれろ'); row('g', 'がぎぐげご');
    row('z', 'ざじずぜぞ'); row('d', 'だぢづでど'); row('b', 'ばびぶべぼ'); row('p', 'ぱぴぷぺぽ');
    Object.assign(MAP, { ya: 'や', yu: 'ゆ', yo: 'よ', wa: 'わ', wo: 'を', shi: 'し', chi: 'ち', tsu: 'つ', fu: 'ふ', ji: 'じ', fa: 'ふぁ', fi: 'ふぃ', fe: 'ふぇ', fo: 'ふぉ' });
    const SMALL = { a: 'ゃ', u: 'ゅ', o: 'ょ' };
    const YOON = { k: 'き', g: 'ぎ', n: 'に', h: 'ひ', m: 'み', r: 'り', b: 'び', p: 'ぴ', s: 'し', z: 'じ', t: 'ち', d: 'ぢ', sh: 'し', ch: 'ち', j: 'じ' };
    Object.keys(YOON).forEach(function (c) {
        Object.keys(SMALL).forEach(function (v) {
            MAP[c + 'y' + v] = YOON[c] + SMALL[v];
            if (c.length > 1 || c === 'j') MAP[c + v] = YOON[c] + SMALL[v]; // sha, cha, ja (no "y")
        });
    });
    const MACRON = { 'ā': 'aa', 'ī': 'ii', 'ū': 'uu', 'ē': 'ee', 'ō': 'ou', 'â': 'aa', 'î': 'ii', 'û': 'uu', 'ê': 'ee', 'ô': 'ou' };

    function chunkToHiragana(s) {
        let out = '';
        for (let i = 0; i < s.length;) {
            const c = s[i];
            if (c === 'n' && s[i + 1] === "'") { out += 'ん'; i += 2; continue; }
            if (/[bcdfghjkmpqrstvwz]/.test(c) && s[i + 1] === c) { out += 'っ'; i++; continue; } // kk, ss, tt, pp...
            if (c === 't' && s.substr(i + 1, 2) === 'ch') { out += 'っ'; i++; continue; }          // tchi -> っち
            let hit = false;
            for (let len = 3; len >= 1; len--) {
                const kana = MAP[s.substr(i, len)];
                if (kana) { out += kana; i += len; hit = true; break; }
            }
            if (hit) continue;
            if (c === 'n') { out += 'ん'; i++; continue; } // n before a consonant or at the end
            return null;
        }
        return out;
    }

    function romajiToHiragana(text) {
        const s = String(text).toLowerCase().replace(/[āīūēōâîûêô]/g, function (m) { return MACRON[m]; }).replace(/’/g, "'");
        // Spaces/hyphens split the word (Reverso writes okurigana as "muko u"), each chunk is converted on its own so a
        // trailing "n" stays ん.
        const chunks = s.split(/[\s-]+/).filter(Boolean);
        if (!chunks.length) return null;
        let out = '';
        for (const chunk of chunks) {
            const part = chunkToHiragana(chunk);
            if (part === null) return null;
            out += part;
        }
        return out;
    }

    function toHiragana(text) {
        return String(text).replace(/[ァ-ヶ]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0x60); });
    }
    // --- /romaji

    const KANJI = /[㐀-䶿一-鿿豈-﫿々〇]/;
    const KANA_ONLY = /^[ぁ-ゖァ-ヺー]+$/;
    const MARK = 'data-rkr';

    const style = document.createElement('style');
    style.textContent = `
        .rkr-reading { margin-left: 0.2em; font-size: 0.8em; font-weight: normal; opacity: 0.8; white-space: nowrap; }
    `;
    document.documentElement.appendChild(style);

    function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

    // Translation chips: data-term = kanji, data-trans = romaji, data-inflected = hiragana reading (only sometimes present).
    function fixTranslation(el) {
        el.setAttribute(MARK, '1');
        const trans = (el.getAttribute('data-trans') || '').trim();
        const inflected = (el.getAttribute('data-inflected') || '').trim();
        const reading = KANA_ONLY.test(inflected) ? toHiragana(inflected) : (trans ? romajiToHiragana(trans) : null);
        if (!reading) return;

        // Hint (tooltip): replace the romaji line by the hiragana reading.
        const title = el.getAttribute('title');
        if (title && trans) {
            const re = new RegExp('(^|<br>)' + escapeRe(trans) + '(?=<br>|</div>|$)');
            el.setAttribute('title', title.replace(re, '$1' + reading));
        }

        // Text: reading in brackets after the kanji.
        const term = el.getAttribute('data-term') || '';
        const shown = el.querySelector('.display-term');
        if (shown && KANJI.test(term) && !el.querySelector('.rkr-reading')) {
            const span = document.createElement('span');
            span.className = 'rkr-reading';
            span.textContent = '(' + reading + ')';
            shown.after(span);
        }
    }

    // Search suggestions: <span class="autocomplete-label">来</span> <span class="payload">ki</span>
    function fixSuggestion(payload) {
        payload.setAttribute(MARK, '1');
        const label = payload.parentElement && payload.parentElement.querySelector('.autocomplete-label');
        if (!label || !KANJI.test(label.textContent)) return;
        const reading = romajiToHiragana(payload.textContent.trim());
        if (reading) payload.textContent = '(' + reading + ')';
    }

    // Romaji shown under the search box for a Japanese query.
    function fixTransliteration() {
        const entry = document.getElementById('entry');
        if (!entry || !/[぀-ヿ㐀-鿿]/.test(entry.value)) return;
        document.querySelectorAll('#transliteration-content .message div:not([' + MARK + '])').forEach(function (div) {
            div.setAttribute(MARK, '1');
            const reading = romajiToHiragana(div.textContent.trim());
            if (reading) div.textContent = reading;
        });
    }

    function run() {
        document.querySelectorAll('.translation[lang="ja"]:not([' + MARK + '])').forEach(fixTranslation);
        document.querySelectorAll('li.ja-flag .payload:not([' + MARK + '])').forEach(fixSuggestion);
        fixTransliteration();
    }

    let timer = 0;
    function schedule() {
        if (timer) return;
        timer = setTimeout(function () { timer = 0; run(); }, 60);
    }

    run();
    // childList only: our own attribute changes do not retrigger the observer; every node is marked, so repeats are no-ops.
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
})();
