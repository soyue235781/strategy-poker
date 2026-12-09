'use strict';
/*
 * Anonymous guest identity for the Joker Challenge.
 *
 * The server issues a random 256-bit id in an HttpOnly cookie (sp_guest, 1 year, SameSite=Lax,
 * Secure on https). JavaScript cannot read or forge it. The database only ever stores its
 * SHA-256 hash, and the socket learns it from the handshake cookie — the client never sends
 * a guest id in a message. POST /api/guest/rotate issues a fresh one (used on logout so
 * the next anonymous games are separate from the account that just logged out).
 */
const crypto = require('crypto');
const { CHALLENGE } = require('../../shared/challenge');

const COOKIE = 'sp_guest';
const MAX_AGE_S = CHALLENGE.GUEST_COOKIE_DAYS * 86400;
const isId = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const hashGuest = (id) => crypto.createHash('sha256').update('guest:' + id).digest('hex');

function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setGuestCookie(req, res, id) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.append('Set-Cookie', `${COOKIE}=${id}; Max-Age=${MAX_AGE_S}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
}

/** Express middleware: make sure every browser has a guest id. */
function guestCookie(req, res, next) {
  if (!isId(readCookie(req.headers.cookie, COOKIE))) setGuestCookie(req, res, crypto.randomBytes(32).toString('hex'));
  next();
}

function rotateHandler(req, res) {
  setGuestCookie(req, res, crypto.randomBytes(32).toString('hex'));
  res.json({ ok: true });
}

/** Guest hash for a socket (from its handshake cookie), or null. */
function guestHashOf(socket) {
  const id = readCookie(socket.handshake.headers.cookie, COOKIE);
  return isId(id) ? hashGuest(id) : null;
}

module.exports = { guestCookie, rotateHandler, guestHashOf, hashGuest, readCookie, COOKIE };
