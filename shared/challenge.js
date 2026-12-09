/* Joker Challenge constants shared by server and browser. */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;

  const CHALLENGE = Object.freeze({
    // An anonymous win can be registered to an account (hall of fame) for this long after it happened.
    REGISTER_TTL_DAYS: 30,
    // Guest cookie lifetime.
    GUEST_COOKIE_DAYS: 365,
    // Anti-abuse: challenge starts per identity (guest/account) and per IP in the window.
    START_LIMIT: 20,
    START_IP_LIMIT: 40,
    START_WINDOW_MS: 10 * 60 * 1000,
    HOF_LIST: 100,
  });

  // Future titles by first-defeat number (structure only; not awarded yet).
  const HOF_TITLES = Object.freeze([
    { key: 'first', max: 1, nameKo: '최초의 격파자' },
    { key: 'top10', max: 10, nameKo: '조커 헌터 10' },
    { key: 'top100', max: 100, nameKo: '조커 헌터 100' },
  ]);
  const titleFor = (seq) => HOF_TITLES.find((t) => seq <= t.max) || null;

  const api = { CHALLENGE, HOF_TITLES, titleFor };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.challenge = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
