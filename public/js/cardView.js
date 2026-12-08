/* Card rendering. Knows nothing about game rules; uses CARD_ASSETS for optional image art. */
window.CardView = (function () {
  'use strict';
  const { constants: C, cards: K } = window.SP;
  const files = (window.CARD_ASSETS && window.CARD_ASSETS.files) || {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function img(key, alt) {
    const i = el('img', 'card-img');
    i.src = files[key];
    i.alt = alt;
    i.draggable = false;
    return i;
  }

  // ---- Pixel-art icons: '#' = filled pixel. Rendered as crisp SVG rects in currentColor.
  const BITMAPS = {
    S: ['....#....', '...###...', '..#####..', '.#######.', '#########', '#########', '.##.#.##.', '....#....', '...###...'],
    H: ['.##...##.', '####.####', '#########', '#########', '.#######.', '..#####..', '...###...', '....#....'],
    D: ['....#....', '...###...', '..#####..', '.#######.', '#########', '.#######.', '..#####..', '...###...', '....#....'],
    C: ['...###...', '..#####..', '..#####..', '##.###.##', '#########', '#########', '##.#.#.##', '....#....', '...###...'],
    JOKER: ['.....#.....', '....###....', '....###....', '###########', '.#########.', '..#######..', '..#######..', '.####.####.', '.###...###.', '##.......##'],
    MIRROR: ['##...#...##', '###.....#.#', '####.#.#..#', '#####.#...#', '####.#.#..#', '###.....#.#', '##...#...##'],
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function pixelIcon(name, cls) {
    const rows = BITMAPS[name];
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', `0 0 ${rows[0].length} ${rows.length}`);
    s.setAttribute('shape-rendering', 'crispEdges');
    s.setAttribute('class', cls);
    s.setAttribute('aria-hidden', 'true');
    rows.forEach((row, y) => {
      // merge horizontal runs into one rect each
      for (let x = 0; x < row.length; x++) {
        if (row[x] !== '#') continue;
        let w = 1;
        while (row[x + w] === '#') w++;
        const r = document.createElementNS(SVG_NS, 'rect');
        r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', w); r.setAttribute('height', 1);
        r.setAttribute('fill', 'currentColor');
        s.append(r);
        x += w - 1;
      }
    });
    return s;
  }

  /**
   * @param card {id,type,suit,rank}  (resolved/copied cards may pass type 'normal')
   * @param o    {small, selected, dim, badge, title, onclick}
   */
  function create(card, o = {}) {
    const c = el('div', 'card');
    const key = K.assetKey(card);
    const label = K.cardLabel(card);
    c.dataset.id = card.id;
    c.title = o.title || label;
    if (o.small) c.classList.add('small');
    if (o.selected) c.classList.add('selected');
    if (o.dim) c.classList.add('dim');
    if (o.onclick) { c.classList.add('clickable'); c.addEventListener('click', o.onclick); c.tabIndex = 0; c.setAttribute('role', 'button'); }

    if (files[key]) {
      c.classList.add('has-img');
      c.append(img(key, label));
    } else if (card.type === 'normal') {
      c.classList.add(card.suit === 'H' || card.suit === 'D' ? 'red' : 'black');
      const r = K.rankLabel(card.rank);
      const tl = el('div', 'corner tl'); tl.append(el('span', 'r', r), pixelIcon(card.suit, 's'));
      const br = el('div', 'corner br'); br.append(el('span', 'r', r), pixelIcon(card.suit, 's'));
      const pip = el('div', 'pip'); pip.append(pixelIcon(card.suit, 'pip-icon'));
      c.append(tl, pip, br);
    } else {
      c.classList.add('special', card.type);
      c.append(pixelIcon(card.type === 'joker' ? 'JOKER' : 'MIRROR', 'card-icon'), el('div', 'sp-label', card.type === 'joker' ? 'JOKER' : 'MIRROR'));
    }
    if (o.badge) c.append(el('div', 'badge', o.badge));
    return c;
  }

  function back(o = {}) {
    const c = el('div', 'card back');
    if (o.small) c.classList.add('small');
    if (files.BACK) { c.classList.add('has-img'); c.append(img('BACK', 'card back')); }
    else c.append(el('div', 'back-pattern'));
    return c;
  }

  const slot = (o = {}) => el('div', 'card slot' + (o.small ? ' small' : ''));

  return { create, back, slot };
})();
