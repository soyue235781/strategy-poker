/* Shared constants. Works in Node (CommonJS) and the browser (window.SP.constants). */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;

  // Tunable game rules — change here, nothing else needs editing.
  const RULES = Object.freeze({
    TOTAL_ROUNDS: 7,
    COMMUNITY_PER_ROUND: 4,
    BANS_PER_ROUND: 1, // community cards each player bans for the opponent (4 - 1 = 3 usable)
    NORMAL_PER_PLAYER: 12,
    SUBMIT_COUNT: 2,
    JOKER_COUNT: 2,
    MIRROR_COUNT: 2,
    POKER_HAND_SIZE: 5,
    NICKNAME_MAX: 12,
  });

  const SUITS = Object.freeze(['S', 'H', 'D', 'C']);
  const SUIT_SYMBOL = Object.freeze({ S: '♠', H: '♥', D: '♦', C: '♣' });
  const SUIT_NAME_KO = Object.freeze({ S: '스페이드', H: '하트', D: '다이아몬드', C: '클럽' });
  const RANKS = Object.freeze([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]); // 14 = A
  const RANK_LABEL = Object.freeze({ 11: 'J', 12: 'Q', 13: 'K', 14: 'A' });

  // Best -> worst. `category` is the numeric strength used for comparison.
  const HAND_RANKS = Object.freeze([
    { category: 10, key: 'FIVE_OF_A_KIND', name: 'Five of a Kind', nameKo: '파이브 오브 어 카인드', desc: '같은 숫자 5장 (복제·변환 카드로만 가능)' },
    { category: 9, key: 'ROYAL_FLUSH', name: 'Royal Flush', nameKo: '로열 스트레이트 플러시', desc: '같은 문양의 10-J-Q-K-A' },
    { category: 8, key: 'STRAIGHT_FLUSH', name: 'Straight Flush', nameKo: '스트레이트 플러시', desc: '같은 문양의 연속된 숫자 5장' },
    { category: 7, key: 'FOUR_OF_A_KIND', name: 'Four of a Kind', nameKo: '포카드', desc: '같은 숫자 4장 + 키커 1장' },
    { category: 6, key: 'FULL_HOUSE', name: 'Full House', nameKo: '풀하우스', desc: '같은 숫자 3장 + 같은 숫자 2장' },
    { category: 5, key: 'FLUSH', name: 'Flush', nameKo: '플러시', desc: '같은 문양 5장' },
    { category: 4, key: 'STRAIGHT', name: 'Straight', nameKo: '스트레이트', desc: '연속된 숫자 5장 (A는 A-2-3-4-5 또는 10-J-Q-K-A)' },
    { category: 3, key: 'THREE_OF_A_KIND', name: 'Three of a Kind', nameKo: '트리플', desc: '같은 숫자 3장' },
    { category: 2, key: 'TWO_PAIR', name: 'Two Pair', nameKo: '투페어', desc: '같은 숫자 2장이 두 쌍' },
    { category: 1, key: 'ONE_PAIR', name: 'One Pair', nameKo: '원페어', desc: '같은 숫자 2장' },
    { category: 0, key: 'HIGH_CARD', name: 'High Card', nameKo: '하이카드', desc: '위 족보에 해당하지 않음' },
  ]);

  // Game / room states.
  const STATES = Object.freeze({
    LOBBY: 'LOBBY',
    READY: 'READY',
    ROUND_START: 'ROUND_START',
    BAN_SELECTION: 'BAN_SELECTION', // each player picks 1 community card the opponent may not use
    CARD_SELECTION: 'CARD_SELECTION',
    WAITING_FOR_OPPONENT: 'WAITING_FOR_OPPONENT',
    REVEAL: 'REVEAL',
    ROUND_RESULT: 'ROUND_RESULT',
    GAME_OVER: 'GAME_OVER',
  });

  const api = { RULES, SUITS, SUIT_SYMBOL, SUIT_NAME_KO, RANKS, RANK_LABEL, HAND_RANKS, STATES };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.constants = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
