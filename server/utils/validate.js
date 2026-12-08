'use strict';
const { RULES } = require('../../shared/constants');

// control chars, zero-width / bidi marks, line separators, BOM, angle brackets
const UNSAFE_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202f\\u2060\\ufeff<>]', 'g');

/** Returns a cleaned nickname or null if invalid. */
function cleanNickname(value) {
  if (typeof value !== 'string') return null;
  const s = value.replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim();
  if (!s || [...s].length > RULES.NICKNAME_MAX) return null;
  return s;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toUpperCase();
  return /^[A-HJ-NP-Z2-9]{6}$/.test(s) ? s : null;
}

module.exports = { cleanNickname, normalizeRoomCode, ROOM_CODE_ALPHABET };
