/*
 * Card image mapping. Edit ONLY this file (and drop images into this folder) to use real card art.
 *
 * Keys:  normal cards  -> "SA", "S2" … "S10", "SJ", "SQ", "SK"  (S/H/D/C + rank label)
 *        specials      -> "JOKER", "MIRROR"
 *        card back     -> "BACK"
 * Values: image URL, e.g. "/assets/cards/SA.svg".
 * Any key left out falls back to the built-in HTML/CSS/SVG card, so partial sets work.
 *
 * Example:
 *   window.CARD_ASSETS.files.SA = '/assets/cards/SA.png';
 *   window.CARD_ASSETS.files.JOKER = '/assets/cards/joker.png';
 *   window.CARD_ASSETS.files.BACK = '/assets/cards/back.png';
 */
window.CARD_ASSETS = {
  files: {},
};
