/* Rivotal client. UI + network only; all authoritative logic lives on the server. */
(function () {
  'use strict';
  const { constants: C, cards: K, pokerEvaluator: E, ranked: RK } = window.SP;
  const GAME_NAME = 'RIVOTAL';
  const L = window.I18N.L; // UI text: Korean key → current language
  const $app = document.getElementById('app');

  // ---------- helpers ----------
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'disabled') e.disabled = true;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }
  const store = {
    get(area, k) { try { return window[area].getItem(k); } catch (e) { return null; } },
    set(area, k, v) { try { window[area].setItem(k, v); } catch (e) { /* ignore */ } },
    del(area, k) { try { window[area].removeItem(k); } catch (e) { /* ignore */ } },
  };
  let toastTimer;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
  }
  const ERR = {
    BAD_NICKNAME: L('닉네임은 1~12자로 입력하세요.'), ROOM_NOT_FOUND: L('방을 찾을 수 없습니다.'), ROOM_FULL: L('방이 가득 찼습니다.'),
    GAME_IN_PROGRESS: L('이미 게임이 진행 중입니다.'), NOT_READY: L('양측 모두 준비해야 합니다.'), NOT_HOST: L('방장만 시작할 수 있습니다.'),
    NEED_OPPONENT: L('상대방을 기다리는 중입니다.'), ALREADY_SUBMITTED: L('이미 제출했습니다.'), CARD_NOT_OWNED: L('보유하지 않은 카드입니다.'),
    BAD_SUBMISSION: L('카드 2장을 정확히 선택하세요.'), BAN_PHASE: L('먼저 밴을 확정하세요.'), ALREADY_BANNED: L('이미 밴을 확정했습니다.'), BAD_BAN: L('이번 라운드 중앙 카드만 밴할 수 있습니다.'), BAD_PHASE: L('지금은 할 수 없는 행동입니다.'), SESSION_INVALID: L('세션이 만료되었습니다.'),
    RATE_LIMIT: L('요청이 너무 많습니다. 잠시 후 다시 시도하세요.'), ALREADY_IN_ROOM: L('이미 방에 입장해 있습니다.'),
    CHALLENGE_ACTIVE: L('진행 중인 조커 챌린지가 있습니다. 다른 창을 확인하세요.'), CHALLENGE_LIMIT: L('짧은 시간에 너무 많이 도전했습니다. 잠시 후 다시 시도하세요.'),
    IN_QUEUE: L('매칭 대기를 먼저 취소하세요.'), LOGIN_REQUIRED: L('랭크 게임은 Google 로그인 후 이용할 수 있습니다.'),
    ALREADY_QUEUED: L('이미 다른 창에서 매칭을 찾는 중입니다.'), ALREADY_IN_GAME: L('다른 창에서 진행 중인 대전이 있습니다. 그 대전을 마친 뒤 다시 시도하세요.'), NO_REMATCH: L('랭크 게임은 재대결이 없습니다.'), OPPONENT_LEFT: L('상대방이 나갔습니다.'), AUTH_FAILED: L('Google 로그인에 실패했습니다.'), AUTH_EXPIRED: L('로그인이 만료되었습니다. 다시 로그인하세요.'),
  };
  const errText = (r) => ERR[r && r.error] || (r && r.message) || L('오류가 발생했습니다.');
  const handName = (e) => (I18N.lang === 'ko' ? e.nameKo : e.name);
  const cardText = (c) => `${C.SUIT_SYMBOL[c.suit]}${K.rankLabel(c.rank)}`;
  // Render a resolved (post Joker/Mirror) card with art matching the *target* card.
  const resolvedCard = (rc, o = {}) => {
    const badge = rc.origin === 'joker' ? L('조커') : rc.origin === 'mirror' ? L('미러') : null;
    return CardView.create({ id: K.normalId(rc.suit, rc.rank), type: 'normal', suit: rc.suit, rank: rc.rank }, Object.assign({ badge }, o));
  };

  // ---------- state ----------
  let socket;
  let session = null; // {code, token} (sessionStorage => per tab, survives refresh)
  try { session = JSON.parse(store.get('sessionStorage', 'sp_session')); } catch (e) { session = null; }
  let view = null;
  let selected = [];
  let sortMode = 'rank';
  let sideTab = 'history';
  let showFinal = false;
  let homeError = '';
  let lastRoundKey = '';
  let animatedRound = 0;
  // Deal animation clocks. Keys identify "new cards appeared"; start times let a re-render
  // in the middle of an animation continue it (negative animation-delay) instead of restarting.
  const anim = { handKey: '', handStart: 0, commKey: '', commStart: 0, resultKey: '', fresh: true };
  const DEAL = { HAND_STAGGER: 0.06, HAND_DUR: 0.6, COMM_STAGGER: 0.2, COMM_DUR: 0.75 };
  const FX = { BANNER_MS: 1400, RESULT_DELAY_MS: 900, RESULT_MS: 1900 };
  const $fx = document.getElementById('fx');

  /** Full-width "ROUND N" strip that slides across the screen. */
  function showRoundBanner(round, total) {
    const final = round === total;
    const el = h('div', { class: 'round-banner' + (final ? ' final' : '') },
      h('div', { class: 'rb-text' }, h('span', { class: 'rb-small', text: final ? 'FINAL' : `${round} / ${total}` }), `ROUND ${round}`));
    el.style.animationDuration = FX.BANNER_MS + 'ms';
    el.firstChild.style.animationDuration = FX.BANNER_MS + 'ms';
    $fx.append(el);
    (final ? GameAudio.sfx.final : GameAudio.sfx.round)();
    setTimeout(() => el.remove(), FX.BANNER_MS + 50);
  }

  /** Big WIN / LOSE / DRAW stamp; confetti on a win, screen shake on a loss. */
  function showResultFx(outcome) {
    const text = { win: 'WIN!', loss: 'LOSE', draw: 'DRAW' }[outcome];
    const el = h('div', { class: 'result-fx ' + outcome }, h('div', { class: 'rf-text', text }));
    if (outcome === 'win') {
      const colors = ['#f7c548', '#5ee07a', '#6fa8ff', '#ff5d73', '#f1ecff'];
      for (let i = 0; i < 36; i++) {
        const a = (i / 36) * Math.PI * 2 + Math.random() * 0.3;
        const r = 160 + Math.random() * 220;
        const p = h('i', { class: 'confetti' });
        p.style.setProperty('--dx', Math.round(Math.cos(a) * r) + 'px');
        p.style.setProperty('--dy', Math.round(Math.sin(a) * r * 0.7 + 120) + 'px');
        p.style.background = colors[i % colors.length];
        p.style.animationDelay = Math.round(Math.random() * 120) + 'ms';
        el.append(p);
      }
    }
    $fx.append(el);
    GameAudio.sfx[outcome === 'loss' ? 'lose' : outcome]();
    if (outcome === 'loss') {
      $app.classList.remove('shake'); void $app.offsetWidth; $app.classList.add('shake');
      setTimeout(() => $app.classList.remove('shake'), 600);
    }
    setTimeout(() => el.remove(), FX.RESULT_MS);
  }

  /** Mark a card to play the deal-from-deck + flip animation, if it is still running. */
  function dealAnim(el, start, delay, dur) {
    if (!start) return;
    const t = (performance.now() - start) / 1000;
    if (t >= delay + dur) return;
    const d = (delay - t).toFixed(3) + 's';
    el.classList.add('dealing');
    el.style.animationDelay = d; el.style.animationDuration = dur + 's';
    const cover = CardView.back();
    cover.classList.add('cover');
    cover.style.animationDelay = d; cover.style.animationDuration = dur + 's';
    el.append(cover);
    el.addEventListener('animationend', (e) => { if (e.target === el) { el.classList.remove('dealing'); cover.remove(); } });
  }

  /** After the DOM is in place: point every dealing card's start offset at the deck pile. */
  function positionDeals() {
    const deck = document.querySelector('.deck .card');
    if (!deck) return;
    const d = deck.getBoundingClientRect();
    document.querySelectorAll('.card.dealing').forEach((el) => {
      el.style.animationName = 'none'; // measure the resting position, not a transformed one
      const r = el.getBoundingClientRect();
      el.style.animationName = '';
      el.style.setProperty('--fx', Math.round(d.left - r.left) + 'px');
      el.style.setProperty('--fy', Math.round(d.top - r.top) + 'px');
    });
  }
  let nickDraft = store.get('localStorage', 'sp_nick') || '';
  let codeDraft = new URLSearchParams(location.search).get('room') || '';

  // ---------- account (Google login) & quick match ----------
  let config = { googleClientId: '', statsPersistent: false, aiJokerPeek: 100 };
  let account = null; // {nickname, stats} once the server accepted our login
  let accountToken = store.get('localStorage', 'sp_account');
  let gisReady = false;
  let matching = null; // {since, mode} while waiting in a matchmaking queue
  let joining = false;
  const fmtClock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function setAccountToken(t) { accountToken = t; if (t) store.set('localStorage', 'sp_account', t); else store.del('localStorage', 'sp_account'); }
  function signedIn(profile) {
    account = profile;
    if (!nickDraft && profile.nickname) { nickDraft = profile.nickname; store.set('localStorage', 'sp_nick', nickDraft); }
    render();
  }
  function loadGoogle() {
    if (!config.googleClientId || document.getElementById('gsi-script')) return;
    const s = document.createElement('script');
    s.id = 'gsi-script'; s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => {
      google.accounts.id.initialize({
        client_id: config.googleClientId,
        callback: async (resp) => {
          const r = await call('auth:google', { credential: resp.credential });
          if (!r.ok) return toast(errText(r) + L(' 다시 시도할 수 있습니다.'));
          setAccountToken(r.accountToken);
          claimDismissed = true;
          signedIn(r.profile);
          announceClaim(r.profile.claim, true);
          // This browser's anonymous records now belong to the account: start a fresh anonymous identity.
          rotateGuest(false);
          refreshChallenge();
        },
      });
      gisReady = true; render();
    };
    s.onerror = () => toast(L('Google 로그인을 불러오지 못했습니다.'));
    document.head.append(s);
  }
  async function resumeLogin() {
    if (!accountToken) return;
    const r = await call('auth:resume', { accountToken });
    if (r.ok) { signedIn(r.profile); announceClaim(r.profile.claim, false); refreshChallenge(); }
    else if (r.error === 'AUTH_EXPIRED') { setAccountToken(null); account = null; rotateGuest(true); render(); }
  }
  async function logout() {
    await call('auth:logout', { accountToken });
    setAccountToken(null); account = null;
    if (gisReady) google.accounts.id.disableAutoSelect();
    rotateGuest(true); // new anonymous identity, so the next guest games are not mixed with the account
    render();
  }
  /** Ask the server for a new HttpOnly guest cookie; reconnect so the socket uses it. */
  async function rotateGuest(reconnect) {
    try { await fetch('/api/guest/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); } catch (e) { return; }
    if (reconnect && socket) { socket.disconnect(); socket.connect(); }
  }
  /** Tell the user what happened to this browser's anonymous Joker Challenge records at login. */
  function announceClaim(claim, explicit) {
    if (!claim) return;
    if (claim.refused) { if (explicit) toast(L('이 브라우저의 조커 챌린지 기록은 이미 다른 계정에 등록되어 있어 옮기지 않았습니다.')); return; }
    if (claim.error) { toast(L('조커 챌린지 기록 등록에 실패했습니다. 잠시 후 다시 로그인해 주세요.')); return; }
    if (claim.hof && claim.hof.isNew) toast(L('명예의 전당 No.{0} 로 등록되었습니다!', claim.hof.seq));
    else if (claim.hof) toast(L('조커 격파 기록이 계정에 반영되었습니다. (누적 {0}회)', claim.hof.wins));
    else if (claim.moved) toast(L('비로그인 도전 기록 {0}건을 계정에 옮겼습니다.', claim.moved));
    else if (explicit) toast(L('로그인했습니다.'));
  }
  const statLine = (s) => L('{0}전 {1}승 {2}패 {3}무', s.games, s.wins, s.losses, s.draws) + (s.games ? L(' · 승률 {0}%', Math.round((s.wins / s.games) * 100)) : '');
  const tierOf = (key) => RK.tierByKey(key);
  function tierBadge(tier, small) {
    return h('span', { class: 'tier-badge' + (small ? ' small' : ''), style: `--tc:${tier.color}`, text: L(tier.nameKo) });
  }
  function daysLeft(end) {
    const ms = end - Date.now();
    const d = Math.floor(ms / 86400000);
    return d >= 1 ? L('{0}일 남음', d) : L('{0}시간 남음', Math.max(1, Math.ceil(ms / 3600000)));
  }
  /** Current-season ranked card: tier (or placement progress), MMR, record, rank. */
  function rankedBox(r) {
    const P = RK.RANKED.PLACEMENT_GAMES;
    const tier = RK.tierByKey(r.tier || RK.tierFor(r.mmr).key);
    return h('div', { class: 'rank-box' },
      h('div', { class: 'rank-head' }, h('span', { text: L('{0} 시즌', r.season) }), h('span', { class: 'note', text: daysLeft(r.seasonEnd) })),
      r.placed
        ? h('div', { class: 'rank-main' }, tierBadge(tier), h('span', { class: 'mmr', text: `${r.mmr} MMR` }), r.rank && h('span', { class: 'note', text: `#${r.rank}` }))
        : h('div', { class: 'rank-main' }, h('span', { class: 'tier-badge unranked', text: L('배치 중') }), h('span', { class: 'note', text: L('배치 {0}/{1}', r.games, P) })),
      h('div', { class: 'note', text: L('랭크 {0}승 {1}패 {2}무', r.wins, r.losses, r.draws) }),
      r.prev && r.prev.placed && h('div', { class: 'note' }, L('지난 시즌({0}) ', r.prev.season), tierBadge(tierOf(r.prevTier || RK.tierFor(r.prev.mmr).key), true)));
  }
  async function showLeaderboard() {
    const r = await call('rank:board');
    if (!r.ok) return toast(errText(r));
    const body = r.top.length
      ? h('table', { class: 'res board-table' },
        h('tr', null, h('th', { text: L('순위') }), h('th', { text: L('닉네임') }), h('th', { text: L('티어') }), h('th', { text: 'MMR' }), h('th', { text: L('전적') })),
        r.top.map((x) => h('tr', { class: x.isMe ? 'me' : '' },
          h('td', { text: x.rank }), h('td', { text: x.nickname }), h('td', null, tierBadge(tierOf(x.tier), true)),
          h('td', { text: x.mmr }), h('td', { text: L('{0}승 {1}패 {2}무', x.wins, x.losses, x.draws) }))))
      : h('p', { class: 'note', text: L('아직 배치 {0}판을 마친 플레이어가 없습니다.', RK.RANKED.PLACEMENT_GAMES) });
    openModal(L('랭킹 · {0} 시즌', r.season), h('div', null,
      h('p', { class: 'note', text: L('시즌 종료까지 {0} · 상위 {1}명 · 배치 {2}판 완료자만 표시', daysLeft(r.seasonEnd), r.boardSize || 50, RK.RANKED.PLACEMENT_GAMES) }),
      body,
      h('h3', { text: L('티어 구간') }),
      h('div', { class: 'tier-legend' },
        h('div', null, tierBadge(RK.JOKER_TIER, true), h('span', { class: 'note', text: L(' 시즌 순위 1~{0}위 (MMR 무관)', r.jokerTierSize) })),
        RK.TIERS.slice().reverse().map((t) => h('div', null, tierBadge(t, true), h('span', { class: 'note', text: t.min === -Infinity ? ` ~ ${RK.TIERS[1].min - 1}` : ` ${t.min}+` })))),
      h('p', { class: 'note', text: L('조커 티어는 배치 {0}판을 마친 플레이어 중 현재 시즌 상위 {1}명입니다. 순위가 밀려나면 MMR에 맞는 티어로 돌아갑니다.', RK.RANKED.PLACEMENT_GAMES, r.jokerTierSize) })));
  }
  function chooseAi(nickname, setErr) {
    const start = async (difficulty) => {
      closeModal();
      const r = await call('ai:start', { nickname, difficulty });
      if (!r.ok) return setErr(errText(r));
      saveSession({ code: r.code, token: r.token });
    };
    const LEVELS = [
      ['easy', L('쉬움'), L('기본 족보만 보고 냅니다. 실수가 많아 처음 배우기 좋습니다.')],
      ['normal', L('보통'), L('상대 패를 확률로 추정하고 이번 라운드 승률을 계산합니다. 강한 카드를 조금 아낍니다.')],
      ['hard', L('어려움'), L('카드 가치를 상황에 따라 다시 계산하고, 상대 성향을 읽고, 질 라운드는 버리기도 합니다.')],
      ['master', L('마스터'), L('당신과 똑같은 공개 정보만으로 게임 전체 승률을 끝까지 계산하는 AI 대전 최고 난이도입니다.')],
    ];
    // The Joker is not offered here: it is only reachable through the Joker Challenge.
    openModal(L('AI 대전 난이도'), h('div', { class: 'stack ai-levels' },
      LEVELS.map(([key, name, desc]) => h('button', { class: `ai-level${key === 'normal' ? ' primary' : ''}${key === 'master' ? ' master' : ''}`, onclick: () => start(key) },
        h('span', { class: 'ai-name', text: name }), h('span', { class: 'ai-desc', text: desc }))),
      h('p', { class: 'note', text: L('AI 성향(공격형·수비형·실리형·분석형·변칙형·적응형)은 게임마다 무작위로 정해집니다. AI 대전의 AI는 상대와 같은 공개 정보만 봅니다. AI 대전은 전적·MMR에 반영되지 않습니다.') }),
      h('p', { class: 'note', text: L('최강의 상대 「조커」는 메인 화면의 ★ 조커 챌린지에서만 도전할 수 있습니다.') })));
  }
  function accountBox() {
    if (account) {
      return h('div', { class: 'account-box' },
        h('div', { class: 'acc-title', text: L('GOOGLE 로그인됨') }),
        account.ranked && rankedBox(account.ranked),
        h('div', { class: 'acc-stats', text: L('전체 ') + statLine(account.stats) }),
        !config.statsPersistent && h('div', { class: 'note', text: L('※ 서버에 DB가 연결되지 않아 재시작 시 전적이 초기화됩니다.') }),
        h('div', { class: 'row' }, h('button', { class: 'small ghost', text: L('순위표'), onclick: showLeaderboard }), h('button', { class: 'small ghost', text: L('로그아웃'), onclick: logout })));
    }
    if (!config.googleClientId) return null;
    return h('div', { class: 'account-box' },
      gsiSlot(),
      h('div', { class: 'note', text: L('로그인하면 전적이 저장됩니다. 로그인 없이도 플레이할 수 있습니다.') }));
  }
  const gsiSlot = () => h('div', { class: 'gsi-btn', 'data-gsi': '1' }, !gisReady && h('span', { class: 'note', text: L('Google 로그인 불러오는 중…') }));
  /** Render Google's sign-in button into every empty slot on the page (home, challenge screen, popup). */
  function mountGoogleButton() {
    if (!gisReady) return;
    document.querySelectorAll('[data-gsi="1"]').forEach((el) => {
      el.dataset.gsi = 'done';
      google.accounts.id.renderButton(el, { type: 'standard', theme: 'filled_black', size: 'large', text: 'signin_with', shape: 'rectangular', locale: I18N.lang, width: 260 });
    });
  }

  // ---------- Joker Challenge & hall of fame ----------
  let challengeOpen = false;
  let challengeInfo = null; // from the server: global stats, hall of fame, my record (never trusted from the client)
  let claimDismissed = false; // "등록하지 않고 나가기" for the guest-win popup of the current game
  const pct = (r) => (r == null ? '-' : `${(r * 100).toFixed(r > 0 && r < 0.01 ? 2 : 1)}%`);
  const fmtDate = (t) => { const d = new Date(t); return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`; };
  async function refreshChallenge() {
    if (!socket || !socket.connected) return;
    const r = await call('challenge:info');
    if (r.ok) { challengeInfo = r; if (challengeOpen || !view) render(); }
  }
  function openChallenge() {
    if (!nickDraft.trim()) { homeError = ERR.BAD_NICKNAME; render(); return; }
    challengeOpen = true; render(); refreshChallenge();
  }
  async function startChallenge() {
    const go = async () => {
      closeModal();
      const r = await call('ai:start', { nickname: nickDraft, difficulty: 'joker' });
      if (!r.ok) return toast(errText(r));
      claimDismissed = false; challengeOpen = false;
      saveSession({ code: r.code, token: r.token });
    };
    // First challenge in this browser: show the detailed rules once (incl. the Joker's abilities and public listing).
    if (store.get('localStorage', 'sp_joker_ok') === '1') return go();
    openModal(L('조커 챌린지 상세 규칙'), h('div', { class: 'stack joker-confirm' },
      h('div', { class: 'joker-title', text: '★ JOKER ★' }),
      challengeRules(),
      h('div', { class: 'row' },
        h('button', { class: 'joker-btn', text: L('확인하고 도전'), onclick: () => { store.set('localStorage', 'sp_joker_ok', '1'); go(); } }),
        h('button', { class: 'ghost', text: L('취소'), onclick: closeModal }))));
  }
  /** Detailed challenge rules. The Joker's real abilities are listed here (not advertised on the main screens). */
  function challengeRules() {
    const peek = Number(challengeInfo ? challengeInfo.peek : config.aiJokerPeek ?? 100);
    const li = (t) => h('li', { text: t });
    return h('ul', { class: 'ch-rules' },
      li(L('일반 게임과 같은 규칙(7라운드·중앙 카드 밴·조커/미러)으로 조커 AI와 1:1 대결합니다. 이기면 격파입니다.')),
      peek > 0 && li(L('조커의 능력: 조커는 게임 시작 시 {0} 알고 시작합니다. 당신이 아직 공개하지 않은 밴·제출 카드와 앞으로 나올 중앙 카드는 조커도 알 수 없습니다.', peek >= 100 ? L('당신의 개인 패를 모두') : L('당신의 개인 패 중 {0}%(게임 시작 때 정해진 카드)를', peek))),
      li(L('도전 횟수 제한은 없고, 로그인하지 않아도 도전할 수 있습니다. 모든 결과는 서버가 판정해 기록합니다.')),
      li(L('밴 {0}초, 카드 제출 {1}초 시간 제한이 있습니다. 시간이 끝나면 고르던 카드가 확정되고 나머지는 자동으로 채워지며, {2}회 연속 시간 초과는 기권(실패)입니다.', tsec('banMs', 30), tsec('submitMs', 120), turnCfg().maxTimeouts || 3)),
      li(L('도전 도중 나가거나, 접속이 끊긴 뒤 90초 안에 돌아오지 않으면 실패로 기록됩니다. 서버 문제로 끝나지 못한 도전은 무효입니다.')),
      account
        ? li(L('로그인 상태: 격파하면 확인 절차 없이 닉네임과 격파 기록이 명예의 전당에 공개 등록됩니다. 이메일·실명은 표시되지 않습니다.'))
        : li(L('비로그인 상태: 기록은 이 브라우저에 저장되며, 격파 후 Google 로그인하면 명예의 전당에 닉네임과 함께 등록됩니다.')),
      li(L('격파 번호는 실제로 격파한 순서대로 서버가 부여하며, 한 번 받은 번호는 바뀌지 않습니다.')));
  }
  const showChallengeRules = () => openModal(L('조커 챌린지 상세 규칙'), h('div', { class: 'joker-confirm' }, challengeRules()));
  function statTile(label, value, cls) {
    return h('div', { class: 'ch-tile' + (cls ? ' ' + cls : '') }, h('div', { class: 'ch-val', text: value }), h('div', { class: 'ch-label', text: label }));
  }
  function hofTable(list) {
    if (!list.length) return h('p', { class: 'note', style: 'text-align:center', text: L('아직 조커를 격파한 플레이어가 없습니다. 첫 번째 격파자가 되어 보세요!') });
    return h('table', { class: 'res hof-table' },
      // compact for phones: defeat number, nickname, first defeat date (the rest stays in the DB)
      h('tr', null, h('th', { text: 'No.' }), h('th', { text: L('닉네임') }), h('th', { text: L('격파일') })),
      list.map((x) => {
        const t = window.SP.challenge && window.SP.challenge.titleFor(x.seq);
        return h('tr', { class: x.isMe ? 'me' : '' },
          h('td', { class: 'hof-seq' + (x.seq === 1 ? ' first' : ''), text: x.seq }),
          h('td', { class: 'hof-name' }, x.nickname, t && x.seq === 1 && h('span', { class: 'hof-title', text: ' ' + L(t.nameKo) })),
          h('td', { class: 'hof-date', text: fmtDate(x.firstAt) }));
      }));
  }
  function renderChallenge() {
    const ci = challengeInfo;
    const cur = ci && ci.stats.all; // all-time totals across every Joker version (no per-version split)
    const me = ci && ci.me;
    const back = () => { challengeOpen = false; render(); };
    const unclaimed = me && !me.loggedIn && me.summary.unclaimedWins > 0;
    return h('div', { class: 'center-screen' }, h('div', { class: 'card-panel stack challenge-panel' },
      h('div', { class: 'joker-title', text: '★ JOKER CHALLENGE ★' }),
      h('p', { class: 'ch-tagline', text: L('모든 전략의 정점. 당신의 한계를 시험하는 최강의 상대입니다.') }),
      h('p', { class: 'ch-desc', text: ci && ci.stats.hofCount
        ? L('지금까지 조커를 쓰러뜨린 이는 단 {0}명. 격파에 성공하면 당신의 이름이 격파 순번과 함께 명예의 전당에 영원히 새겨집니다.', ci.stats.hofCount)
        : L('아직 아무도 조커를 쓰러뜨리지 못했습니다. 첫 번째 격파자가 되어 명예의 전당 No.1에 이름을 새기세요.') }),
      h('div', { class: 'divider', text: L('전체 도전 현황') }),
      ci
        ? h('div', { class: 'ch-stats' },
          statTile(L('누적 도전'), cur.attempts.toLocaleString()), statTile(L('실패'), cur.failures.toLocaleString()),
          statTile(L('격파'), cur.wins.toLocaleString(), 'win'), statTile(L('격파율'), pct(cur.rate), 'rate'),
          statTile(L('명예의 전당'), L('{0}명', ci.stats.hofCount), 'hof'))
        : h('p', { class: 'note', style: 'text-align:center', text: L('불러오는 중…') }),
      ci && cur.draws > 0 && h('p', { class: 'note', style: 'text-align:center', text: L('무승부 {0}', cur.draws) }),
      ci && !ci.persistent && h('p', { class: 'note', style: 'text-align:center', text: L('※ 서버에 DB가 연결되지 않아 재시작 시 기록이 초기화됩니다.') }),
      me && h('div', { class: 'ch-me' },
        h('b', { text: me.loggedIn ? L('내 기록') : L('이 브라우저의 기록 (비로그인)') }),
        h('span', { text: L(' 도전 {0} · 실패 {1} · 격파 {2}', me.summary.attempts, me.summary.failures, me.summary.wins) }),
        me.hof && h('div', { class: 'note', text: L('명예의 전당 No.{0} · 누적 격파 {1}회 · 최단 {2}라운드', me.hof.seq, me.hof.wins, me.hof.bestRounds) })),
      unclaimed && h('div', { class: 'claim-box' },
        h('b', { text: L('등록되지 않은 격파 기록이 {0}건 있습니다.', me.summary.unclaimedWins) }),
        h('p', { class: 'note', text: L('Google 로그인하면 이 브라우저의 기록과 함께 명예의 전당에 등록됩니다.') }),
        config.googleClientId && gsiSlot()),
      account
        ? h('p', { class: 'note', text: L('로그인 상태: 격파하면 닉네임과 기록이 명예의 전당에 자동으로 공개 등록됩니다. (이메일·실명 비공개)') })
        : h('p', { class: 'note', text: L('비로그인 상태: 기록은 이 브라우저에 연결되어 저장됩니다. 격파 후 로그인하면 명예의 전당에 등록할 수 있습니다.') }),
      h('button', { class: 'joker-btn big', text: L('조커에게 도전하기'), onclick: startChallenge }),
      h('button', { class: 'ghost small', text: L('상세 규칙'), onclick: showChallengeRules }),
      h('div', { class: 'divider', text: L('명예의 전당') }),
      ci ? hofTable(ci.hof) : null,
      h('p', { class: 'note', text: L('격파 번호는 서버가 실제 격파 시점에 부여하며 바뀌지 않습니다(등록되지 않은 격파로 번호가 비어 있을 수 있습니다).') }),
      h('button', { class: 'ghost', text: L('메인 화면'), onclick: back })));
  }

  /** Guest beat the Joker: offer to register the (already counted) win with a Google login. */
  function claimPopup() {
    document.getElementById('claim-pop')?.remove();
    const pop = h('div', { id: 'claim-pop', class: 'modal claim-modal' }, h('div', { class: 'modal-box claim-box-pop' },
      h('div', { class: 'joker-title', text: L('조커를 격파했습니다!') }),
      h('p', { text: L('명예의 전당에 당신의 승리를 기록하시겠습니까? 로그인하면 격파 기록과 닉네임이 등록됩니다.') }),
      h('div', { class: 'claim-login' }, h('div', { class: 'claim-label', text: L('Google 로그인 및 기록 등록') }),
        config.googleClientId ? gsiSlot() : h('p', { class: 'note', text: L('이 서버에는 Google 로그인이 설정되어 있지 않습니다.') })),
      h('p', { class: 'note', text: L('격파는 이미 전체 통계에 반영되었습니다. 지금 등록하지 않아도 30일 안에 이 브라우저에서 로그인하면 등록할 수 있습니다.') }),
      h('button', { class: 'ghost', text: L('등록하지 않고 나가기'), onclick: () => { claimDismissed = true; pop.remove(); } })));
    document.body.append(pop);
  }
  setInterval(() => {
    const el = document.getElementById('match-time');
    if (el && matching) el.textContent = fmtClock(Date.now() - matching.since);
  }, 500);

  const call = (ev, payload) => new Promise((res) => socket.emit(ev, payload || {}, res));
  function saveSession(s) { session = s; if (s) store.set('sessionStorage', 'sp_session', JSON.stringify(s)); else store.del('sessionStorage', 'sp_session'); }
  function leaveLocal(msg) {
    const wasChallenge = !!(view && view.challenge);
    saveSession(null); view = null; selected = []; showFinal = false; homeError = msg || '';
    if (wasChallenge) { challengeOpen = true; refreshChallenge(); } // back to the challenge screen
    history.replaceState(null, '', location.pathname);
    render();
  }

  // ---------- modals ----------
  function openModal(title, body) {
    const m = document.getElementById('modal');
    m.replaceChildren(h('div', { class: 'modal-box' }, h('h2', { text: title }), body,
      h('div', { class: 'modal-actions' }, h('button', { text: L('닫기'), onclick: closeModal }))));
    m.classList.remove('hidden');
    m.dataset.final = '';
    m.onclick = (e) => { if (e.target === m) closeModal(); };
  }
  function closeModal() { document.getElementById('modal').classList.add('hidden'); }

  // ---------- settings: volume + language ----------
  function settingsButton() {
    return h('div', { class: 'sound-ctl' }, h('button', { class: 'small ghost', text: '⚙ ' + L('설정'), onclick: showSettings }));
  }
  function showSettings() {
    const slider = (key, label) => {
      const out = h('b', { class: 'vol-val', text: Math.round(GameAudio.getVolume(key) * 100) + '%' });
      const input = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(GameAudio.getVolume(key) * 100)), 'aria-label': label });
      input.addEventListener('input', () => { GameAudio.setVolume(key, input.value / 100); out.textContent = input.value + '%'; });
      if (key === 'sfx') input.addEventListener('change', () => GameAudio.sfx.banPick());
      return h('label', { class: 'vol-row' }, h('span', { text: label }), input, out);
    };
    const langs = h('div', { class: 'row lang-row' }, I18N.LANGS.map((x) => h('button', {
      class: x.key === I18N.lang ? 'primary small' : 'ghost small', text: x.label, onclick: () => I18N.setLang(x.key),
    })));
    openModal(L('설정'), h('div', { class: 'stack settings' },
      h('h3', { text: L('소리') }), slider('master', L('전체 음량')), slider('bgm', L('배경음악')), slider('sfx', L('효과음')),
      h('h3', { text: I18N.lang === 'ko' ? L('언어') + ' · Language' : L('언어') }), langs, h('p', { class: 'note', text: L('언어를 바꾸면 페이지를 새로 불러옵니다(진행 중인 게임은 이어집니다).') })));
  }
  function showRules() {
    const li = (...t) => h('li', null, ...t);
    openModal(L('게임 규칙'), h('div', null,
      h('ul', null,
        li(L('총 56장: 일반 52장 + 조커 2장 + 미러 2장. 각 플레이어는 일반 12장 + 조커 1 + 미러 1 = 14장을 받고, 남은 일반 28장이 공용 덱입니다.')),
        li(L('매 라운드 공용 카드 4장이 공개됩니다.')),
        li(L('밴: 각자 공용 카드 1장을 비공개로 골라 확정합니다. 고른 카드는 상대방만 사용할 수 없고, 나는 그대로 사용할 수 있습니다. 같은 카드를 서로 밴해도 됩니다. 확정 후에는 바꿀 수 없고, 양측이 모두 확정하면 동시에 공개됩니다.')),
        li(L('그다음 각자 개인 카드 2장을 비공개로 제출합니다. 제출 후에는 변경할 수 없습니다.')),
        li(L('양측이 모두 제출하면 동시에 공개되고, 각자 밴되지 않은 공용 카드 3장 + 개인 카드 2장 = 5장으로 족보를 겨룹니다.')),
        li(L('밴된 공용 카드도 공개·소모된 카드라 이후 라운드에 다시 나오지 않습니다.')),
        li(L('라운드 승리 1점, 패배/무승부 0점. 베팅·칩은 없습니다. 사용한 카드는 이후 라운드에 다시 쓸 수 없습니다.')),
        li(L('조커: 가장 높은 족보를 만드는 일반 카드(52종 중 하나)로 자동 변환됩니다.')),
        li(L('미러: 함께 제출한 나머지 개인 카드 1장의 숫자·문양을 복제합니다. 조커와 함께 내면 조커의 변환 결과를 복제합니다.')),
        li(L('최대 7라운드. 점수 차이가 남은 라운드 수보다 커지면 즉시 종료됩니다. 최종 점수가 같으면 무승부입니다.')),
        li(L('동일 족보는 숫자와 키커로 비교하며, 문양 우열은 없습니다. 모두 같으면 무승부입니다.')),
        li(L('시간 제한(빠른 대전·랭크 대전·조커 챌린지): 밴 {0}초, 카드 제출 {1}초. 시간이 끝나면 고르던 카드가 확정되고, 고르지 않은 부분은 자동으로 채워집니다. {2}회 연속 시간 초과는 기권패입니다. 친구 대전·연습용 AI 대전에는 시간 제한이 없습니다.', tsec('banMs', 30), tsec('submitMs', 120), turnCfg().maxTimeouts || 3)),
        li(L('랭크 티어: 브론즈(~899) · 실버(900+) · 골드(1100+) · 플래티넘(1300+) · 다이아몬드(1500+). 조커 티어는 MMR과 관계없이 현재 시즌 순위 상위 {0}명(배치 완료자)에게 주어집니다.', (config.match && config.match.jokerTierSize) || 5))),
      h('p', { class: 'note', text: L('※ 서버가 재시작되면 진행 중인 게임은 사라지고 결과는 기록되지 않습니다.') })));
  }
  const turnCfg = () => (config.match && config.match.turn) || {};
  const tsec = (k, d) => Math.round((turnCfg()[k] || d * 1000) / 1000);
  function handTable(activeCategory) {
    return h('ul', { class: 'rank-list' }, C.HAND_RANKS.map((r, i) =>
      h('li', { class: r.category === activeCategory ? 'active' : '' },
        h('span', { class: 'n', text: i + 1 }),
        h('div', null, h('div', { text: I18N.lang === 'ko' ? `${r.nameKo} (${r.name})` : r.name }), h('div', { class: 'd', text: L(r.desc) })))));
  }
  const showHands = () => openModal(L('족보 순위'), handTable(-1));

  // ---------- home ----------
  function renderHome() {
    const err = h('div', { class: 'err', id: 'home-err', text: homeError });
    const nick = h('input', { placeholder: L('닉네임 (1~12자)'), maxlength: 24, value: nickDraft, 'aria-label': L('닉네임') });
    const code = h('input', { placeholder: L('방 코드 6자리'), maxlength: 6, value: codeDraft, 'aria-label': L('방 코드'), style: 'text-transform:uppercase;letter-spacing:.2em;text-align:center' });
    nick.addEventListener('input', () => { nickDraft = nick.value; store.set('localStorage', 'sp_nick', nickDraft); });
    code.addEventListener('input', () => { codeDraft = code.value; });
    const setErr = (m) => { err.textContent = m || ''; homeError = m || ''; };
    async function enter(ev, payload) {
      setErr('');
      const r = await call(ev, payload);
      if (!r.ok) return setErr(errText(r));
      saveSession({ code: r.code, token: r.token });
      history.replaceState(null, '', location.pathname);
    }
    async function findMatch(mode) {
      setErr('');
      if (joining) return; // repeated clicks while the request is on its way
      joining = true;
      const r = await call('match:join', { nickname: nick.value, mode, lang: I18N.lang }).finally(() => { joining = false; });
      if (!r.ok) return setErr(errText(r));
      if (!view) { matching = { since: Date.now(), mode }; render(); }
    }
    function vsAi() {
      setErr('');
      if (!nick.value.trim()) return setErr(ERR.BAD_NICKNAME);
      chooseAi(nick.value, setErr);
    }
    async function cancelMatch() { matching = null; render(); await call('match:cancel'); }
    const logo = h('div', { class: 'logo' }, h('div', { class: 'mark', text: GAME_NAME }), h('div', { class: 'sub', text: '2-PLAYER STRATEGY CARD GAME' }), h('div', { class: 'suits', text: '♠ ♥ ♦ ♣' }));
    if (matching) {
      const ranked = matching.mode === 'ranked';
      return h('div', { class: 'center-screen' }, h('div', { class: 'card-panel stack' }, logo,
        h('div', { class: 'searching' + (ranked ? ' ranked' : '') },
          // mode, elapsed time, search status, cancel — nothing else (no AI hints / countdowns)
          h('div', { class: 'search-mode', text: ranked ? L('RANKED · 랭크 대전') : L('QUICK MATCH · 빠른 대전') }),
          h('div', { class: 'search-title', text: L('상대 탐색 중') }), h('div', { class: 'search-dots', text: '♠ ♥ ♦ ♣' }),
          h('div', { class: 'note' }, L('경과 시간 '), h('b', { id: 'match-time', text: fmtClock(Date.now() - matching.since) }))),
        h('button', { text: L('매칭 취소'), onclick: cancelMatch }),
        settingsButton()));
    }
    return h('div', { class: 'center-screen' }, h('div', { class: 'card-panel stack' },
      logo,
      accountBox(),
      nick,
      h('div', { class: 'mode-grid' },
        h('button', { class: 'primary', text: L('빠른 대전'), onclick: () => findMatch('quick') }),
        h('button', { class: 'ranked-btn', text: L('랭크 게임'), title: account ? '' : L('Google 로그인 필요'), onclick: () => (account ? findMatch('ranked') : setErr(ERR.LOGIN_REQUIRED)) }),
        h('button', { text: L('AI 대전'), onclick: vsAi }),
        h('button', { class: 'joker-btn', text: L('★ 조커 챌린지'), onclick: () => { setErr(''); if (!nick.value.trim()) return setErr(ERR.BAD_NICKNAME); openChallenge(); } })),
      challengeInfo && !account && challengeInfo.me.summary.unclaimedWins > 0 && h('div', { class: 'claim-box' },
        h('b', { text: L('명예의 전당에 등록되지 않은 조커 격파 기록이 있습니다.') }),
        h('p', { class: 'note', text: L('Google 로그인하면 바로 등록됩니다.') })),
      !account && h('div', { class: 'note', style: 'text-align:center', text: L('랭크 게임은 Google 로그인이 필요합니다.') }),
      h('div', { class: 'divider', text: L('친구와 하기') }),
      h('button', { text: L('방 만들기'), onclick: () => enter('room:create', { nickname: nick.value }) }),
      h('div', { class: 'divider', text: L('또는') }),
      code,
      h('button', { text: L('방 코드로 입장'), onclick: () => enter('room:join', { nickname: nick.value, code: code.value }) }),
      err,
      h('div', { class: 'row' }, h('button', { class: 'ghost', text: L('게임 규칙'), onclick: showRules }), h('button', { class: 'ghost', text: L('전체 족보'), onclick: showHands }), h('button', { class: 'ghost', text: L('순위표'), onclick: showLeaderboard })),
      settingsButton()));
  }

  // ---------- lobby ----------
  async function copy(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); } catch (e) {
      const t = h('input', { value: text }); document.body.append(t); t.select();
      try { document.execCommand('copy'); toast(okMsg); } catch (e2) { toast(L('복사하지 못했습니다: ') + text); }
      t.remove();
    }
  }
  function renderLobby(v) {
    const me = v.players[v.you];
    const isHost = me.isHost;
    const both = v.players.length === 2;
    const link = `${location.origin}/?room=${v.code}`;
    const rows = [0, 1].map((i) => {
      const p = v.players[i];
      if (!p) return h('div', { class: 'player-row' }, h('span', { class: 'dot' }), h('span', { class: 'name note', text: L('상대방을 기다리는 중…') }));
      return h('div', { class: 'player-row' }, h('span', { class: 'dot ' + (p.connected ? 'on' : 'off') }),
        h('span', { class: 'name', text: p.nickname + (i === v.you ? L(' (나)') : '') }),
        p.isHost && h('span', { class: 'tag host', text: L('방장') }),
        h('span', { class: 'tag', text: p.connected ? L('접속 중') : L('접속 끊김') }),
        h('span', { class: 'tag' + (p.ready ? ' ok' : ''), text: p.ready ? L('준비 완료') : L('대기') }));
    });
    const notice = v.notice && h('div', { class: 'notice', text: L('상대방이 방을 나갔습니다. 새 상대를 기다리거나 방을 나갈 수 있습니다.') });
    return h('div', { class: 'center-screen' }, h('div', { class: 'card-panel stack' },
      h('div', { class: 'logo' }, h('div', { class: 'mark', text: L('대기실') })),
      h('div', { class: 'code-box', text: v.code }),
      h('div', { class: 'row' }, h('button', { text: L('방 코드 복사'), onclick: () => copy(v.code, L('방 코드를 복사했습니다.')) }), h('button', { text: L('초대 링크 복사'), onclick: () => copy(link, L('초대 링크를 복사했습니다.')) })),
      notice, ...rows,
      h('div', { class: 'row' },
        h('button', { class: me.ready ? '' : 'primary', text: me.ready ? L('준비 취소') : L('준비'), onclick: async () => { const r = await call('room:ready', { ready: !me.ready }); if (!r.ok) toast(errText(r)); } }),
        isHost && h('button', { class: 'primary', text: L('게임 시작'), disabled: !(both && v.players.every((p) => p.ready)), onclick: async () => { const r = await call('room:start'); if (!r.ok) toast(errText(r)); } })),
      !isHost && both && h('div', { class: 'note', text: L('양측이 준비되면 방장이 게임을 시작합니다.') }),
      h('button', { class: 'ghost', text: L('방 나가기'), onclick: leaveRoom }),
      settingsButton()));
  }
  async function leaveRoom() { await call('room:leave'); leaveLocal(); }

  // ---------- game ----------
  const SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3 };
  function sortHand(hand) {
    const sp = hand.filter((c) => c.type !== 'normal').sort((a, b) => a.id.localeCompare(b.id));
    const n = hand.filter((c) => c.type === 'normal');
    n.sort(sortMode === 'rank' ? (a, b) => b.rank - a.rank || SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit] : (a, b) => SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit] || b.rank - a.rank);
    return sp.concat(n);
  }

  function evalBlock(ev) {
    return h('div', { class: 'eval-block' }, h('div', { class: 'hn', text: `${handName(ev)} (${ev.order}/${ev.total})` }),
      h('div', { class: 'cards-row' }, ev.cards.map((rc) => resolvedCard(rc, { small: true }))));
  }

  function previewPanel(g, mine) {
    const box = h('div', null, h('h3', { text: g.mySubmission ? L('제출한 카드의 족보') : L('예상 족보') }));
    let cards = null;
    if (g.mySubmission) cards = g.mySubmission.map((id) => g.hand.find((c) => c.id === id)).filter(Boolean);
    else if (selected.length === 2) cards = selected.map((id) => g.hand.find((c) => c.id === id));
    let active = -1;
    const oppBan = g.ban && g.ban.opponent; // community card I may NOT use this round
    if (g.state === 'BAN_SELECTION') {
      box.append(h('p', { class: 'note', text: L('밴 결과가 공개되면, 상대가 밴한 중앙 카드를 제외하고 예상 족보를 계산합니다.') }));
    } else if (cards && cards.length === 2 && g.community.length) {
      // Same rule as the server: my usable community (4 − opponent's ban) + my 2 cards.
      const res = E.evaluateWithBan(cards, g.community, oppBan);
      active = res.category;
      box.append(h('div', { class: 'preview-name', text: handName(res) }),
        h('div', { class: 'note', text: L('전체 {0}개 중 {1}위', res.total, res.order) }),
        h('div', { class: 'sub-label', text: L('족보를 구성하는 5장') }),
        h('div', { class: 'preview-cards' }, res.cards.map((rc) => resolvedCard(rc, { small: true }))));
      const t = res.transforms;
      if (t.joker) box.append(h('div', { class: 'trans', text: t.joker.used ? L('조커 → {0} (자동 변환)', cardText(t.joker.as)) : L('조커: 족보에 사용되지 않음') }));
      if (t.mirror) box.append(h('div', { class: 'trans', text: t.mirror.used ? L('미러 → {0} 복제', cardText(t.mirror.as)) : L('미러: 족보에 사용되지 않음') }));
      const bannedCard = oppBan && g.community.find((c) => c.id === oppBan);
      if (bannedCard) {
        box.append(h('div', { class: 'sub-label', text: L('✖ 상대가 밴한 중앙 카드 (사용 불가)') }),
          h('div', { class: 'preview-cards' }, CardView.create(bannedCard, { small: true, dim: true })));
      }
    } else {
      box.append(h('p', { class: 'note', text: L('개인 카드 2장을 선택하면, 사용 가능한 중앙 카드 3장과 조합한 예상 족보가 표시됩니다.') }));
    }
    // Collapsible (tap the title) so the card tracker below is reachable on phones; remembered per browser.
    const open = store.get('localStorage', 'sp_hands_open') !== '0';
    box.append(h('h3', { class: 'fold' + (open ? ' open' : ''), role: 'button', tabindex: '0', 'aria-expanded': String(open),
      onclick: () => { store.set('localStorage', 'sp_hands_open', open ? '0' : '1'); render(); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } } },
    h('span', { class: 'fold-arrow', text: open ? '▼' : '▶' }), L(' 족보 순위표'), !open && h('span', { class: 'note', text: L(' (눌러서 펼치기)') })),
    ...(open ? [handTable(active)] : []));
    return box;
  }

  function trackerPanel(g) {
    const used = new Set(); const usedSp = new Set();
    for (const rec of g.history) {
      rec.community.forEach((c) => used.add(c.id));
      for (const side of [rec.me, rec.opponent]) side.cards.forEach((c) => (c.type === 'normal' ? used : usedSp).add(c.id));
    }
    const resultPhase = g.state === 'ROUND_RESULT' || g.state === 'GAME_OVER';
    const current = new Set(resultPhase ? [] : g.community.map((c) => c.id));
    const mine = new Set(g.hand.map((c) => c.id));
    const cls = (id) => (used.has(id) || usedSp.has(id) ? 'used' : current.has(id) ? 'current' : mine.has(id) ? 'mine' : '');
    const grid = h('div', { class: 'tracker' });
    for (const suit of C.SUITS) for (let i = C.RANKS.length - 1; i >= 0; i--) {
      const c = { id: K.normalId(suit, C.RANKS[i]), suit, rank: C.RANKS[i] };
      grid.append(h('div', { class: `tcell ${suit === 'H' || suit === 'D' ? 'red' : ''} ${cls(c.id)}`, title: c.id, text: `${C.SUIT_SYMBOL[suit]}${K.rankLabel(c.rank)}` }));
    }
    const sp = h('div', { class: 'tracker-sp' }, K.createSpecialCards().map((c) =>
      h('div', { class: `tcell ${cls(c.id)}`, text: c.type === 'joker' ? L('조커 {0}', c.id.slice(-1)) : L('미러 {0}', c.id.slice(-1)) })));
    const lg = (color, t) => h('div', null, h('i', { style: `background:${color}` }), t);
    return h('div', null, grid, sp, h('div', { class: 'legend' },
      lg('rgba(108,140,255,.4)', L('내가 보유')), lg('rgba(212,175,106,.5)', L('현재 라운드 공용 카드')), lg('#0003', L('사용됨 (공개 기록)')), lg('var(--bg2)', L('미공개 (상대 패 / 미래 공용 덱 여부는 알 수 없음)'))));
  }

  // ---------- ban selection (tentative pick lives in this tab until confirmed) ----------
  // Kept in sessionStorage so a refresh / reconnect during BAN_SELECTION restores the pick.
  const banKeyOf = (v) => `${v.code}:${v.game.round}`;
  function getBanPick(v) {
    try { const s = JSON.parse(store.get('sessionStorage', 'sp_banpick')); return s && s.key === banKeyOf(v) ? s.id : null; } catch (e) { return null; }
  }
  function setBanPick(v, id) { store.set('sessionStorage', 'sp_banpick', JSON.stringify({ key: banKeyOf(v), id })); }

  // ---------- ban markers ----------
  /** How a community card is affected this round, from MY point of view. */
  function banState(id, myBan, oppBan) {
    const mine = id === myBan; const theirs = id === oppBan;
    if (mine && theirs) return { cls: 'ban-both', label: L('⛔✖ 양측 사용 불가') };
    if (theirs) return { cls: 'ban-opp', label: L('✖ 내 사용 불가') };
    if (mine) return { cls: 'ban-mine', label: L('⛔ 상대 사용 불가') };
    return null;
  }
  const banText = (community, id) => { const c = community.find((x) => x.id === id); return c ? cardText(c) : '-'; };
  /** Wrap a community card with its ban marker (icon + text, not colour alone). */
  function banWrap(cardEl, id, myBan, oppBan, small, reveal) {
    const st = banState(id, myBan, oppBan);
    const wrap = h('div', { class: 'comm-slot' + (small ? ' small' : '') + (st ? ' ' + st.cls : '') }, cardEl);
    if (st) {
      // my ban → BAN stamp (card stays usable for me); opponent's ban → red ✖ (card unusable for me)
      if (st.cls !== 'ban-opp') cardEl.append(h('span', { class: 'ban-stamp' + (reveal ? ' reveal' : ''), text: 'BAN' }));
      if (st.cls !== 'ban-mine') cardEl.append(h('span', { class: 'ban-x' + (reveal ? ' reveal' : ''), 'aria-hidden': 'true', text: '✖' }));
      if (!small) wrap.append(h('div', { class: 'ban-tag', text: st.label }));
      else wrap.title = st.label;
    }
    return wrap;
  }

  function historyPanel(g) {
    if (!g.history.length) return h('p', { class: 'note', text: L('아직 진행된 라운드가 없습니다.') });
    const label = { win: L('승리'), loss: L('패배'), draw: L('무승부') };
    return h('div', null, g.history.slice().reverse().map((rec) =>
      h('div', { class: 'hist' },
        h('div', { class: 'hh' }, h('span', { text: `Round ${rec.round}` }), h('span', { class: rec.outcome, text: label[rec.outcome] })),
        h('div', { class: 't', text: L('공용 카드') }),
        h('div', { class: 'mini' }, rec.community.map((c) => banWrap(CardView.create(c, { small: true }), c.id, rec.me.banned, rec.opponent.banned, true))),
        h('div', { class: 't ban-line' },
          L('⛔ 내 밴: {0} · ✖ 상대 밴: {1}', banText(rec.community, rec.me.banned), banText(rec.community, rec.opponent.banned))),
        h('div', { class: 't' }, L('내 카드: '), h('b', { text: handName(rec.me.eval) })),
        h('div', { class: 'mini' }, rec.me.cards.map((c) => CardView.create(c, { small: true }))),
        h('div', { class: 't' }, L('상대 카드: '), h('b', { text: handName(rec.opponent.eval) })),
        h('div', { class: 'mini' }, rec.opponent.cards.map((c) => CardView.create(c, { small: true }))))));
  }

  function renderGame(v) {
    const g = v.game;
    const me = v.players[v.you];
    const opp = v.players[1 - v.you] || { nickname: L('상대'), connected: false };
    const inResult = g.state === 'ROUND_RESULT' || g.state === 'GAME_OVER';
    const forfeited = g.result && g.result.forfeit;
    const last = inResult && !forfeited ? g.history[g.history.length - 1] || null : null;
    const submitted = !!g.mySubmission;
    const ban = g.ban || {};
    const banning = g.state === 'BAN_SELECTION';
    const banPick = banning && !ban.mine ? getBanPick(v) : null;
    const canSelect = !inResult && !submitted && !banning;
    const handById = new Map(g.hand.map((c) => [c.id, c]));
    const key = g.round + ':' + g.state;
    const animate = inResult && animatedRound !== g.round;
    if (animate) animatedRound = g.round;
    if (key !== lastRoundKey) { lastRoundKey = key; }

    // ----- top bar (opponent)
    const o = g.opponent;
    const modeLabel = { quick: L('빠른 대전'), ranked: L('랭크'), ai: L('AI 대전') }[v.mode];
    const leaveMsg = v.mode === 'ranked' && g.state !== 'GAME_OVER'
      ? L('지금 나가면 기권패로 처리되어 MMR이 내려갑니다. 나갈까요?')
      : v.challenge && v.challenge.active ? L('지금 나가면 조커 챌린지 실패(기권)로 기록됩니다. 나갈까요?')
        : v.mode === 'quick' && g.state !== 'GAME_OVER' ? L('지금 나가면 기권패로 처리됩니다. 나갈까요?') : L('방을 나가면 진행 중인 게임이 종료됩니다. 나갈까요?');
    const top = h('div', { class: 'topbar' },
      modeLabel && h('span', { class: 'mode-tag ' + v.mode, text: modeLabel }),
      h('span', { class: 'dot ' + (opp.connected ? 'on' : 'off') }),
      h('span', { class: 'who', text: `${opp.nickname}` }),
      opp.tier && opp.tier !== 'UNRANKED' && tierBadge(tierOf(opp.tier), true),
      opp.left ? h('span', { class: 'chip gone', style: 'text-decoration:none', text: L('상대가 나갔습니다') })
        : !opp.connected && h('span', { class: 'chip gone', style: 'text-decoration:none', text: v.mode === 'ranked' ? L('접속 끊김 ({0}초 안에 돌아오지 않으면 기권)', RK.RANKED.FORFEIT_GRACE_MS / 1000) : L('접속 끊김 (재접속 대기)') }),
      h('span', { class: 'stat' }, L('승점 '), h('b', { text: g.scores.opponent })),
      h('span', { class: 'stat' }, L('남은 카드 '), h('b', { text: o.cardsLeft })),
      h('span', { class: 'chip ' + (o.hasJoker ? 'have' : 'gone'), text: L('조커 ') + (o.hasJoker ? L('보유') : L('소진')) }),
      h('span', { class: 'chip ' + (o.hasMirror ? 'have' : 'gone'), text: L('미러 ') + (o.hasMirror ? L('보유') : L('소진')) }),
      banning
        ? h('span', { class: 'chip ' + (ban.opponentConfirmed ? 'ok' : 'wait'), text: ban.opponentConfirmed ? L('밴 완료') : L('밴 선택 중') })
        : h('span', { class: 'chip ' + (o.submitted || inResult ? 'ok' : 'wait'), text: o.submitted || inResult ? L('제출 완료') : L('선택 중') }),
      h('span', { class: 'spacer' }),
      settingsButton(),
      h('button', { class: 'ghost small', text: L('규칙'), onclick: showRules }),
      h('button', { class: 'ghost small', text: L('방 나가기'), onclick: () => { if (confirm(leaveMsg)) leaveRoom(); } }));

    // ----- center
    const oppRow = h('div', { class: 'cards-row' });
    if (last) last.opponent.cards.forEach((c) => oppRow.append(CardView.create(c, animate ? { } : {})));
    else if (o.submitted) { oppRow.append(CardView.back(), CardView.back()); }
    else { oppRow.append(CardView.slot(), CardView.slot()); }
    const myRow = h('div', { class: 'cards-row' });
    if (last) last.me.cards.forEach((c) => myRow.append(CardView.create(c)));
    else if (submitted) g.mySubmission.forEach((id) => myRow.append(CardView.create(handById.get(id))));
    else { for (let i = 0; i < 2; i++) myRow.append(selected[i] ? CardView.create(handById.get(selected[i])) : CardView.slot()); }
    if (animate) [...oppRow.children, ...myRow.children].forEach((c, i) => { c.classList.add('flip'); c.style.animationDelay = i * 0.12 + 's'; });

    // Sequence on a new round: ROUND banner -> (round 1: hand deal) -> community deal.
    // `fresh` = first state after loading the page (rejoin): skip banner / result effects.
    const now = performance.now();
    const commKey = g.community.map((c) => c.id).join();
    const newRound = !!commKey && commKey !== anim.commKey;
    const lead = newRound && !anim.fresh ? FX.BANNER_MS * 0.85 : 0;
    if (newRound && !anim.fresh) showRoundBanner(g.round, g.totalRounds);
    if (g.round === 1 && g.history.length === 0 && g.hand.length === C.RULES.NORMAL_PER_PLAYER + 2) {
      const hk = g.hand.map((c) => c.id).sort().join();
      if (hk !== anim.handKey) {
        anim.handKey = hk; anim.handStart = now + lead;
        g.hand.forEach((c, i) => GameAudio.at(anim.handStart + i * DEAL.HAND_STAGGER * 1000 + 40, GameAudio.sfx.deal));
      }
    }
    if (newRound) {
      anim.commKey = commKey;
      const handEnd = anim.handStart + (DEAL.HAND_STAGGER * (C.RULES.NORMAL_PER_PLAYER + 1) + DEAL.HAND_DUR) * 1000;
      anim.commStart = Math.max(now + lead, handEnd - 300); // community follows the hand deal
      g.community.forEach((c, i) => GameAudio.at(anim.commStart + (i * DEAL.COMM_STAGGER + DEAL.COMM_DUR * 0.6) * 1000, GameAudio.sfx.place));
    }
    // Round result effect, once per resolved round, after the reveal flip.
    const resultKey = anim.handKey + ':' + g.history.length;
    if (forfeited && anim.resultKey !== resultKey + ':ff') {
      anim.resultKey = resultKey + ':ff';
      if (!anim.fresh) showResultFx(forfeited === 'me' ? 'loss' : forfeited === 'both' ? 'draw' : 'win');
    } else if (inResult && last && resultKey !== anim.resultKey) {
      anim.resultKey = resultKey;
      if (!anim.fresh) setTimeout(() => showResultFx(last.outcome), FX.RESULT_DELAY_MS);
    }
    // Ban reveal: both bans become visible together, once per round.
    const banRevealKey = `${v.code}:${g.round}:${ban.opponent || ''}`;
    const revealNow = !!ban.opponent && anim.banKey !== banRevealKey;
    if (revealNow) {
      anim.banKey = banRevealKey;
      if (!anim.fresh) GameAudio.sfx.banReveal();
    }
    const canPickBan = banning && !ban.mine;
    const myBanShown = ban.mine || banPick; // confirmed, or the tentative pick
    const commRow = h('div', { class: 'cards-row comm-row' + (canPickBan ? ' ban-picking' : '') }, g.community.map((c, i) => {
      const e = CardView.create(c, canPickBan ? {
        onclick: () => { setBanPick(v, c.id); sendTentative({ ban: c.id }); GameAudio.sfx.banPick(); render(); },
        title: L('이 카드를 상대방이 쓰지 못하게 밴'),
      } : {});
      dealAnim(e, anim.commStart, i * DEAL.COMM_STAGGER, DEAL.COMM_DUR);
      const wrap = banWrap(e, c.id, myBanShown, ban.opponent, false, revealNow && !anim.fresh);
      if (canPickBan && c.id === banPick) wrap.classList.add('ban-pick');
      return wrap;
    }));
    const remaining = (g.totalRounds - g.round) * C.RULES.COMMUNITY_PER_ROUND; // not yet revealed
    const deck = h('div', { class: 'deck' + (remaining ? '' : ' empty'), title: L('공용 덱') },
      h('div', { class: 'deck-stack' }, CardView.back()),
      h('div', { class: 'deck-count', text: L('덱 {0}', remaining) }));

    let status;
    if (g.result && g.result.void) {
      status = h('div', { class: 'banner draw', text: L('경기 무효') });
    } else if (forfeited) {
      const why = g.result.reason === 'timeout' ? L('시간 초과 ') : '';
      status = forfeited === 'both'
        ? h('div', { class: 'banner draw', text: L('양측 시간 초과 · 무승부') })
        : h('div', { class: 'banner ' + (forfeited === 'me' ? 'loss' : 'win'), text: forfeited === 'me' ? why + L('기권패') : L('상대 {0}기권 · 승리!', why) });
    } else if (inResult && last) {
      const label = { win: L('승리!'), loss: L('패배'), draw: L('무승부') }[last.outcome];
      status = h('div', { class: 'banner ' + last.outcome + (animate ? ' pop' : ''), text: label });
    } else if (banning && !ban.mine) status = h('div', { class: 'note ban-note', text: L('⛔ 상대방이 사용할 수 없는 중앙 카드를 선택하세요') });
    else if (banning) status = h('div', { class: 'note', text: ban.opponentConfirmed ? L('밴 결과 공개 중…') : L('상대방의 밴 선택 대기 중…') });
    else if (submitted) status = h('div', { class: 'note', text: L('상대방의 제출을 기다리는 중…') });
    else status = h('div', { class: 'note', text: L('개인 카드 2장을 선택하고 제출하세요. (✖ 표시된 중앙 카드는 사용할 수 없습니다)') });

    const actions = [];
    if (g.state === 'ROUND_RESULT') {
      actions.push(h('button', { class: 'primary', disabled: g.nextReady.me, text: g.nextReady.me ? L('상대방 대기 중…') : L('다음 라운드'), onclick: async () => { const r = await call('game:next'); if (!r.ok) toast(errText(r)); } }));
    } else if (g.state === 'GAME_OVER') {
      actions.push(h('button', { class: 'primary', text: L('최종 결과 보기'), onclick: () => { showFinal = true; render(); } }));
    }

    const board = h('div', { class: 'board' },
      h('div', { class: 'round-head' },
        h('div', { class: 'round', text: `ROUND ${g.round} / ${g.totalRounds}` }),
        turnClock(v),
        h('div', { class: 'score', text: `${g.scores.me} : ${g.scores.opponent}` })),
      v.turn && v.turn.streak.me > 0 && g.state !== 'GAME_OVER' && h('div', { class: 'note timeout-warn', text: L('시간 초과 {0}/{1}회 연속 — {2}회 연속이면 기권패로 처리됩니다. 직접 선택하면 초기화됩니다.', v.turn.streak.me, v.turn.max, v.turn.max) }),
      h('div', { class: 'area' }, h('div', { class: 'label', text: L('{0}의 제출', opp.nickname) }), oppRow, last && evalBlock(last.opponent.eval)),
      h('div', { class: 'area' }, h('div', { class: 'label', text: L('공용 카드') }), h('div', { class: 'comm-line' }, deck, commRow)),
      h('div', { class: 'area' }, h('div', { class: 'label', text: L('나의 제출') }), myRow, last && evalBlock(last.me.eval)),
      status, actions);

    // ----- hand
    const handEl = h('div', { class: 'hand-cards' });
    const visible = sortHand(g.hand.filter((c) => !(g.mySubmission && g.mySubmission.includes(c.id))));
    visible.forEach((c, i) => {
      const e = CardView.create(c, {
        selected: selected.includes(c.id), dim: !canSelect,
        onclick: canSelect ? () => toggle(c.id, g) : null,
      });
      dealAnim(e, anim.handStart, i * DEAL.HAND_STAGGER, DEAL.HAND_DUR);
      handEl.append(e);
    });
    const hand = h('div', { class: 'hand-panel' },
      h('div', { class: 'hand-head' },
        h('b', { text: L('내 카드 ({0}장)', visible.length) }),
        banning ? h('span', { class: 'count', text: L('밴 단계') }) : h('span', { class: 'count', text: L('선택 {0}/2', selected.length) }),
        h('div', { class: 'seg' },
          h('button', { class: sortMode === 'rank' ? 'on' : '', text: L('숫자순'), onclick: () => { sortMode = 'rank'; render(); } }),
          h('button', { class: sortMode === 'suit' ? 'on' : '', text: L('문양순'), onclick: () => { sortMode = 'suit'; render(); } })),
        h('span', { class: 'spacer' }),
        banning
          ? h('button', {
            class: 'primary ban-btn', text: ban.mine ? L('밴 확정됨') : L('밴 확정'), disabled: !!ban.mine || !banPick,
            onclick: async () => {
              const r = await call('game:ban', { cardId: banPick });
              if (!r.ok) toast(errText(r)); else GameAudio.sfx.banConfirm();
            },
          })
          : h('button', {
            class: 'primary', text: submitted ? L('제출 완료') : L('카드 제출'), disabled: !(canSelect && selected.length === 2),
            onclick: async () => {
              const r = await call('game:submit', { cardIds: selected });
              if (!r.ok) toast(errText(r));
            },
          })),
      handEl);

    // ----- sides
    const left = h('div', { class: 'side left' },
      h('div', { class: 'tabs' },
        h('button', { class: sideTab === 'history' ? 'on' : '', text: L('라운드 기록'), onclick: () => { sideTab = 'history'; render(); } }),
        h('button', { class: sideTab === 'tracker' ? 'on' : '', text: L('카드 기록'), onclick: () => { sideTab = 'tracker'; render(); } })),
      sideTab === 'history' ? historyPanel(g) : trackerPanel(g));
    const right = h('div', { class: 'side right' }, previewPanel(g));

    return h('div', { class: 'game' }, top, h('div', { class: 'layout' }, left, h('div', { class: 'center' }, board, hand), right));
  }

  function toggle(id, g) {
    if (selected.includes(id)) selected = selected.filter((x) => x !== id);
    else if (selected.length < 2) selected = selected.concat(id);
    else return toast(L('최대 2장까지 선택할 수 있습니다.'));
    sendTentative({ cardIds: selected.slice() });
    render();
  }

  // ---------- turn timer (quick / ranked) ----------
  // The deadline lives on the server; the client only shows it. Unconfirmed picks are sent to the
  // server (debounced) so that, if time runs out, the server can confirm them instead of a random choice.
  let clockOffset = 0; // server clock − local clock, from each room:state
  let tentTimer = null;
  function sendTentative(sel) {
    if (!view || !view.turn) return;
    clearTimeout(tentTimer);
    tentTimer = setTimeout(() => { call('game:tentative', sel); }, 250);
  }
  const turnLeft = (turn) => turn.deadline - (Date.now() + clockOffset);
  function turnClock(v) {
    const tn = v.turn;
    if (!tn || !tn.deadline || !v.game || v.game.state === 'GAME_OVER') return null;
    const label = { ban: L('밴'), submit: L('제출'), result: L('다음 라운드') }[tn.phase] || '';
    const left = turnLeft(tn);
    return h('div', { class: 'turn-clock' + (tn.phase !== 'result' && left < 10000 ? ' warn' : '') + (tn.phase === 'result' ? ' soft' : ''), id: 'turn-clock', 'data-label': label },
      `⏱ ${label} ${fmtClock(left + 999)}`);
  }
  setInterval(() => {
    const el = document.getElementById('turn-clock');
    if (!el || !view || !view.turn) return;
    const left = turnLeft(view.turn);
    el.textContent = `⏱ ${el.dataset.label} ${fmtClock(left + 999)}`;
    if (view.turn.phase !== 'result') el.classList.toggle('warn', left < 10000);
  }, 250);

  // ---------- final result ----------
  function finalModal(v) {
    const g = v.game; const res = g.result;
    const me = v.players[v.you]; const opp = v.players[1 - v.you];
    const title = { me: [L('승리!'), 'win'], opponent: [L('패배'), 'loss'], draw: [L('무승부'), 'draw'] }[res.winner];
    const outLabel = { win: L('승'), loss: L('패'), draw: L('무') };
    const best = (side) => (res.bestHands[side] ? `${handName(res.bestHands[side])}` : '-');
    const rematchSent = me.rematch; const oppWants = opp && opp.rematch;
    const canRematch = v.mode !== 'ranked' && !(opp && opp.left);
    let rankLine = null;
    if (v.mode === 'ranked') {
      if (v.ranked) {
        const t0 = tierOf(v.ranked.tierBefore || RK.tierFor(v.ranked.before).key); const t1 = tierOf(v.ranked.tierAfter || RK.tierFor(v.ranked.after).key);
        const placing = !v.ranked.tierAfter; // still in placement games: no tier yet
        const sign = v.ranked.delta > 0 ? '+' : '';
        rankLine = h('div', { class: 'rank-result' },
          h('span', { class: 'delta ' + (v.ranked.delta > 0 ? 'up' : v.ranked.delta < 0 ? 'down' : ''), text: `${sign}${v.ranked.delta} MMR` }),
          h('span', { class: 'note', text: `${v.ranked.before} → ${v.ranked.after}` }),
          placing ? h('span', { class: 'tier-badge unranked small', text: L('배치 중') }) : tierBadge(t1, true),
          !placing && v.ranked.tierBefore && t0.key !== t1.key && h('b', { text: RK.ALL_TIERS.indexOf(t1) > RK.ALL_TIERS.indexOf(t0) ? L('승급!') : L('강등') }));
      } else rankLine = h('div', { class: 'rank-result note', text: account ? L('MMR 반영 중…') : '' });
    }
    const why = res.reason === 'timeout' ? L('시간 초과 ') : res.reason === 'disconnect' ? L('접속 종료 ') : '';
    const forfeitLine = res.void
      ? h('p', { class: 'note', style: 'text-align:center', text: L('서버 오류로 이번 경기는 무효 처리되었습니다. 전적·MMR에 반영되지 않습니다.') })
      : res.forfeit && h('p', { class: 'note', style: 'text-align:center', text: res.forfeit === 'both' ? L('양측 모두 시간 초과로 무승부 처리되었습니다.') : res.forfeit === 'me' ? why + L('기권패 처리되었습니다.') : L('상대방 {0}기권으로 승리했습니다.', why) });
    const challengeLine = v.challenge && challengeResultLine(v.challenge);
    const sp = g.specialsUsed.length
      ? h('ul', null, g.specialsUsed.map((s) => {
        const who = s.who === 'me' ? me.nickname : opp.nickname;
        let desc = s.card.type === 'joker' ? L('조커') : L('미러');
        const t = s.card.type === 'joker' ? s.transforms.joker : s.transforms.mirror;
        if (t && t.used) desc += ` → ${cardText(t.as)}`; else desc += L(' (족보에 미사용)');
        return h('li', { text: `R${s.round} · ${who}: ${desc}` });
      }))
      : h('p', { class: 'note', text: L('사용한 특수 카드가 없습니다.') });
    const box = h('div', { class: 'modal-box' },
      h('div', { class: 'final-title ' + title[1], text: title[0] }),
      h('div', { class: 'final-score', text: `${g.scores.me} : ${g.scores.opponent}` }),
      rankLine, forfeitLine, challengeLine,
      h('p', { class: 'note', style: 'text-align:center', text: L('실제 진행 {0}라운드 / 최대 {1}라운드', res.roundsPlayed, g.totalRounds) }),
      h('table', { class: 'res' },
        h('tr', null, h('th', { text: L('라운드') }), h('th', { text: L('결과') }), h('th', { text: L('내 족보') }), h('th', { text: L('상대 족보') })),
        g.history.map((r) => h('tr', null, h('td', { text: r.round }), h('td', { class: r.outcome === 'win' ? 'win-t' : r.outcome === 'loss' ? 'loss-t' : 'draw-t', text: outLabel[r.outcome] }), h('td', { text: handName(r.me.eval) }), h('td', { text: handName(r.opponent.eval) })))),
      h('p', null, h('b', { text: L('최고 족보  ') }), `${me.nickname}: ${best('me')}  /  ${opp.nickname}: ${best('opponent')}`),
      h('h3', { text: L('특수 카드 사용 기록') }), sp,
      account && h('p', { class: 'note', style: 'text-align:center', text: L('내 전적: {0}', statLine(account.stats)) }),
      h('div', { class: 'row', style: 'margin-top:12px' },
        canRematch && h('button', { class: 'primary', disabled: rematchSent, text: rematchSent ? L('상대방 응답 대기 중…') : oppWants ? L('재대결 수락') : v.challenge ? L('다시 도전') : L('재대결'), onclick: async () => { const r = await call('game:rematch'); if (!r.ok) toast(errText(r)); } }),
        h('button', { text: L('라운드 결과 다시 보기'), onclick: () => { showFinal = false; render(); } }),
        h('button', { text: L('메인 화면'), onclick: leaveRoom })));
    const m = document.getElementById('modal');
    m.replaceChildren(box); m.classList.remove('hidden'); m.onclick = null; m.dataset.final = '1';
  }

  /** Joker Challenge outcome on the result screen, as recorded by the server. */
  function challengeResultLine(c) {
    const r = c.result;
    const line = (cls, ...kids) => h('div', { class: 'ch-result ' + cls }, ...kids);
    if (!r) return line('', L('조커 챌린지 기록 중…'));
    if (r.status === 'void') return line('', L('서버 문제로 이번 도전은 무효 처리되었습니다(통계 미반영).'));
    if (r.status === 'not_counted') return line('', L('도전 횟수 제한을 넘어 이번 게임은 기록되지 않았습니다.'));
    if (r.status === 'error') return line('', L('기록 저장 중 오류가 발생했습니다.'));
    if (r.result === 'win') {
      if (r.status === 'registered' && r.hof) {
        return line('win',
          h('div', { class: 'joker-title', text: r.hof.isNew ? L('명예의 전당 No.{0} 등록!', r.hof.seq) : L('조커 격파! (명예의 전당 No.{0})', r.hof.seq) }),
          h('div', { text: L('첫 격파 {0}:{1} · 누적 격파 {2}회 · 최단 {3}라운드 · 첫 격파까지 {4}회 도전', r.hof.firstScore[0], r.hof.firstScore[1], r.hof.wins, r.hof.bestRounds, r.hof.attemptsToFirst) }));
      }
      if (r.status === 'anonymous') {
        return line('win', h('div', { class: 'joker-title', text: L('조커 격파!') }),
          h('div', { text: L('전체 통계에 반영되었습니다. 로그인하면 명예의 전당에 등록됩니다.') }),
          !account && h('button', { class: 'small joker-btn', text: L('명예의 전당 등록'), onclick: () => { claimDismissed = false; render(); } }));
      }
      return line('win', L('조커 격파! 전체 통계에 반영되었습니다.'));
    }
    if (r.result === 'draw') return line('', L('무승부로 기록되었습니다.'));
    return line('loss', r.result === 'forfeit' ? L('조커 챌린지 실패(기권)로 기록되었습니다.') : L('조커 챌린지 실패로 기록되었습니다.'));
  }
  /** Show / hide the guest-win registration popup from the server's view of this game. */
  function syncClaimPopup() {
    const c = view && view.challenge && view.challenge.result;
    const want = !!(c && c.result === 'win' && c.status === 'anonymous' && !account && !claimDismissed && view.game && view.game.state === 'GAME_OVER' && showFinal);
    const pop = document.getElementById('claim-pop');
    if (want && !pop) claimPopup();
    else if (!want && pop) pop.remove();
  }

  // ---------- render ----------
  function render() {
    const modal = document.getElementById('modal');
    let screen;
    if (!view && challengeOpen) { screen = renderChallenge(); }
    else if (!view) { screen = renderHome(); }
    else if (!view.game) { screen = renderLobby(view); }
    else { screen = renderGame(view); }
    $app.replaceChildren(screen);
    document.body.classList.toggle('in-game', !!(view && view.game)); // the intro text is for the home screen only
    mountGoogleButton();
    positionDeals();
    GameAudio.setTrack(view && view.game ? 'game' : 'title');
    if (view) anim.fresh = false;
    const finalOpen = view && view.game && view.game.state === 'GAME_OVER' && showFinal;
    if (finalOpen) finalModal(view);
    else if (modal.dataset.final === '1') { modal.classList.add('hidden'); modal.dataset.final = ''; }
    syncClaimPopup();
    mountGoogleButton();
  }

  // ---------- networking ----------
  function start() {
    socket = io({ reconnectionDelayMax: 3000 });
    const conn = document.getElementById('conn');
    socket.on('connect', async () => {
      conn.classList.add('hidden');
      if (matching) { matching = null; render(); } // the server's queue does not survive a reconnect
      resumeLogin();
      refreshChallenge();
      if (session) {
        const r = await call('room:rejoin', session);
        if (!r.ok) leaveLocal(r.error === 'SESSION_INVALID' ? L('이전 방에 복귀할 수 없습니다. (서버가 재시작되었거나 방이 만료되었습니다.)') : errText(r));
      }
    });
    socket.on('disconnect', () => conn.classList.remove('hidden'));
    socket.on('match:found', (m) => {
      matching = null; saveSession({ code: m.code, token: m.token }); history.replaceState(null, '', location.pathname);
      toast(L('상대를 찾았습니다!'));
    });
    socket.on('account:profile', (p) => { if (account) { account = Object.assign({}, account, p); render(); } });
    socket.on('room:kicked',() => leaveLocal(L('다른 창에서 같은 자리에 접속하여 이 창은 연결이 해제되었습니다.')));
    socket.on('room:state', (v) => {
      const prevRound = view && view.game ? view.game.round : 0;
      const prevCode = view && view.code;
      if (v.serverNow) clockOffset = v.serverNow - Date.now();
      view = v;
      // practice / challenge AI is named "AI (난이도)" by the server: show the level in the UI language
      if (v && v.players) v.players.forEach((p) => { if (p.isBot) p.nickname = p.nickname.replace(/^AI \((.+)\)$/, (m, k) => `AI (${L(k)})`); });
      if (!v.game || v.game.round !== prevRound || v.code !== prevCode) { selected = []; if (!v.game || v.game.state !== 'GAME_OVER') showFinal = false; }
      if (v.game) {
        const ids = new Set(v.game.hand.map((c) => c.id));
        selected = selected.filter((id) => ids.has(id));
        if (v.game.mySubmission || v.game.state === 'ROUND_RESULT' || v.game.state === 'GAME_OVER') selected = [];
      }
      if ((v.state === 'BAN_SELECTION' || v.state === 'CARD_SELECTION') && v.game && v.game.round === 1 && v.game.history.length === 0) { showFinal = false; animatedRound = 0; claimDismissed = false; }
      render();
    });
    render();
    fetch('/api/config').then((r) => r.json()).then((c) => { config = c; loadGoogle(); render(); }).catch(() => {});
  }
  start();
})();
