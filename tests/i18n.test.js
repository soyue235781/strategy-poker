'use strict';
// Every Korean UI line of the client has an English translation (no Korean left in English UI).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
function loadI18n(lang) {
  const store = { sp_lang: lang };
  const ctx = {
    window: {}, navigator: { language: 'en-US' }, location: { reload() {} },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    document: { documentElement: {}, body: { classList: { add() {} } }, getElementById: () => null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/i18n.js'), 'utf8'), ctx);
  return ctx.window.I18N;
}

/** First argument of every L('…') call with a literal key. */
function literalKeys(src) {
  const keys = [];
  const re = /\bL\((['"])((?:\\.|(?!\1).)*)\1/g;
  let m;
  while ((m = re.exec(src))) keys.push(Function(`return ${m[1]}${m[2]}${m[1]}`)());
  return keys;
}

test('i18n: every literal UI key in app.js has an English line', () => {
  const I = loadI18n('en');
  const src = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  const keys = literalKeys(src);
  assert.ok(keys.length > 250, `found ${keys.length} keys`);
  const missing = [...new Set(keys)].filter((k) => !(k in I.DICT.en));
  assert.deepEqual(missing, []);
});

test('i18n: no Korean string literal is left outside L() in app.js', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    .replace(/\bL\((['"])(?:\\.|(?!\1).)*\1/g, 'L(_');
  const left = src.match(/(['"`])[^'"`\n]*[가-힣][^'"`\n]*\1/g) || [];
  assert.deepEqual(left, []);
});

test('i18n: shared names shown through L() are translated (tiers, hands, titles, AI levels)', () => {
  const I = loadI18n('en');
  const C = require('../shared/constants');
  const RK = require('../shared/ranked');
  const CH = require('../shared/challenge');
  const dynamic = [...RK.ALL_TIERS.map((t) => t.nameKo), ...C.HAND_RANKS.map((r) => r.desc),
    ...CH.HOF_TITLES.map((t) => t.nameKo), '쉬움', '보통', '어려움', '마스터', '조커'];
  const missing = dynamic.filter((k) => !(k in I.DICT.en));
  assert.deepEqual(missing, []);
});

test('i18n: placeholders survive translation; Korean is the identity', () => {
  const en = loadI18n('en'); const ko = loadI18n('ko');
  assert.equal(en.L('{0}승 {1}패 {2}무', 3, 1, 0), '3W 1L 0D');
  assert.equal(ko.L('{0}승 {1}패 {2}무', 3, 1, 0), '3승 1패 0무');
  assert.equal(en.L('없는 문장'), '없는 문장', 'unknown keys fall back to Korean');
  for (const [k, v] of Object.entries(en.DICT.en)) {
    const ph = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
    assert.equal(ph(v), ph(k), `placeholders differ: ${k}`);
  }
});
