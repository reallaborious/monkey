import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readScript } from '../scripts/lib.mjs';

// Pulls the DOM-free romaji converter out of reverso-kanji-readings.user.js.
const code = readScript('reverso-kanji-readings.user.js');
const block = code.match(/\/\/ --- romaji[^\n]*\n([\s\S]*?)\/\/ --- \/romaji/);
const { romajiToHiragana, toHiragana } = vm.runInNewContext(`${block[1]}\n({ romajiToHiragana, toHiragana })`);

const CASES = {
  gyaku: 'ぎゃく',
  urahara: 'うらはら',
  'muko u': 'むこう',      // Reverso writes okurigana separated by a space
  mukai: 'むかい',
  tadashi: 'ただし',
  ki: 'き', kii: 'きい', koto: 'こと', kimi: 'きみ',
  kitte: 'きって', matcha: 'まっちゃ', kocchi: 'こっち',
  "ken'yuu": 'けんゆう', 'kin en': 'きんえん', shinnen: 'しんねん', hon: 'ほん', 'han ei': 'はんえい',
  kyōto: 'きょうと', tōkyō: 'とうきょう', ocha: 'おちゃ', jisho: 'じしょ', shyuu: null,
  Nihongo: 'にほんご', tsukue: 'つくえ', fuji: 'ふじ', byouin: 'びょういん', ryokou: 'りょこう',
};

for (const [input, expected] of Object.entries(CASES)) {
  test(`romajiToHiragana(${JSON.stringify(input)})`, () => {
    assert.equal(romajiToHiragana(input), expected);
  });
}

test('transliterated Russian is not romaji', () => {
  for (const s of ["chast'", 'krome', 'kotory', 'kazhdy', 'protivopolozhny', 'chtoby']) {
    assert.equal(romajiToHiragana(s), null, s);
  }
});

test('toHiragana converts katakana and keeps hiragana', () => {
  assert.equal(toHiragana('レーザー'), 'れーざー');
  assert.equal(toHiragana('ぎゃく'), 'ぎゃく');
});
