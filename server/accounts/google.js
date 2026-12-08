'use strict';
/*
 * Google sign-in: the browser gets an ID token (JWT) from Google Identity Services and sends it
 * to us. We verify signature, issuer, expiry and audience (our client ID) with Google's library.
 * No client secret is needed for this flow. We keep only the stable account id ("sub").
 */
const { OAuth2Client } = require('google-auth-library');

// The OAuth client ID is public (it is embedded in the login page). Override with GOOGLE_CLIENT_ID.
const DEFAULT_CLIENT_ID = '30541313517-1hnq7e3qcijd2vkk8ea20ol08d0snd5v.apps.googleusercontent.com';

function clientId() { return process.env.GOOGLE_CLIENT_ID || DEFAULT_CLIENT_ID; }

/** Returns async (credential) => { sub } or throws. */
function createGoogleVerifier(id = clientId()) {
  const client = new OAuth2Client(id);
  return async (credential) => {
    if (typeof credential !== 'string' || credential.length > 4096) throw new Error('bad credential');
    const ticket = await client.verifyIdToken({ idToken: credential, audience: id });
    const p = ticket.getPayload();
    if (!p || !p.sub) throw new Error('no subject');
    return { sub: p.sub };
  };
}

module.exports = { createGoogleVerifier, clientId };
