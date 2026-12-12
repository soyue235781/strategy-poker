'use strict';
// Random player-like nicknames for AI opponents seated by quick / ranked matchmaking.
// Practice AI and the Joker Challenge keep their fixed "AI (난이도)" names.

const FIRST = ['푸른', '조용한', '빠른', '졸린', '용감한', '수상한', '배고픈', '반짝이는', '느긋한', '차가운', '붉은', '작은', '행운의', '새벽의', '은빛', '심야의'];
const SECOND = ['여우', '고양이', '펭귄', '늑대', '수달', '부엉이', '토끼', '호랑이', '다람쥐', '까마귀', '고래', '판다', '참새', '두더지', '사슴', '곰'];
const HANDLES = ['Lucky', 'Shadow', 'Nova', 'Ace', 'Blitz', 'Pixel', 'Ghost', 'Rook', 'Echo', 'Zero', 'Comet', 'Raven', 'Mango', 'Tiger', 'Orbit', 'Frost'];

const pick = (arr, rng) => arr[Math.floor(rng() * arr.length)];

/** A random nickname (≤ 12 chars), different from `avoid`. English UI → Latin handles only. */
function randomBotName(avoid = '', rng = Math.random, lang = 'ko') {
  for (let i = 0; i < 10; i++) {
    const r = lang === 'en' ? 0.5 + rng() * 0.25 : rng();
    let name;
    if (r < 0.45) name = pick(FIRST, rng) + pick(SECOND, rng);
    else if (r < 0.75) name = pick(HANDLES, rng) + Math.floor(rng() * 1000);
    else name = pick(SECOND, rng) + Math.floor(10 + rng() * 90);
    if (name !== avoid) return name;
  }
  return (lang === 'en' ? 'Player' : '익명') + Math.floor(100 + rng() * 900);
}

module.exports = { randomBotName };
