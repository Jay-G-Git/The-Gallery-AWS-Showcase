// Cognito sign-in (OIDC code flow with PKCE).
'use strict';
const { Issuer, generators } = require('openid-client');

let client = null;
const disabled = () => process.env.AUTH_DISABLED === 'true';

async function init() {
  if (disabled()) return;
  const region = process.env.AWS_REGION;
  const issuer = await Issuer.discover(`https://cognito-idp.${region}.amazonaws.com/${process.env.COGNITO_USER_POOL_ID}`);
  client = new issuer.Client({
    client_id: process.env.COGNITO_CLIENT_ID,
    client_secret: process.env.COGNITO_CLIENT_SECRET,
    redirect_uris: [process.env.PUBLIC_URL + '/auth/callback'],
    response_types: ['code'],
  });
}

function requireUser(req, res, next) {
  if (disabled()) { req.session.user = req.session.user || { email: 'local@dev', sub: 'local' }; return next(); }
  const u = req.session && req.session.user;
  if (u && u.exp > Date.now()) return next();
  if (req.path.indexOf('/api/') === 0) return res.status(401).json({ error: 'Signed out. Sign in again.' });
  return res.redirect('/login');
}

function routes(app, log) {
  app.get('/login', (req, res) => {
    if (disabled()) return res.redirect('/');
    const verifier = generators.codeVerifier(), state = generators.state(), nonce = generators.nonce();
    req.session.oidc = { verifier, state, nonce };
    res.redirect(client.authorizationUrl({ scope: 'openid email', state, nonce,
      code_challenge: generators.codeChallenge(verifier), code_challenge_method: 'S256' }));
  });

  app.get('/auth/callback', async (req, res, next) => {
    try {
      const o = req.session.oidc || {};
      const params = client.callbackParams(req);
      const tokens = await client.callback(process.env.PUBLIC_URL + '/auth/callback', params,
        { code_verifier: o.verifier, state: o.state, nonce: o.nonce });
      const c = tokens.claims();
      req.session.oidc = null;
      req.session.user = { email: c.email || c['cognito:username'], sub: c.sub, exp: Date.now() + 12 * 60 * 60 * 1000 };
      log({ type: 'login', user: req.session.user.email });
      res.redirect('/');
    } catch (err) {
      log({ type: 'login-failed', error: String(err.message || err) });
      res.status(400).send('Sign-in failed. <a href="/login">Try again</a>.');
      void next;
    }
  });

  app.get('/logout', (req, res) => {
    req.session = null;
    if (disabled()) return res.redirect('/');
    const u = new URL(`https://${process.env.COGNITO_DOMAIN}/logout`);
    u.searchParams.set('client_id', process.env.COGNITO_CLIENT_ID);
    u.searchParams.set('logout_uri', process.env.PUBLIC_URL + '/signed-out');
    res.redirect(u.toString());
  });
  app.get('/signed-out', (req, res) => res.type('html').send('<p style="font-family:sans-serif">Signed out. <a href="/login">Sign in</a></p>'));
}

module.exports = { init, requireUser, routes };
