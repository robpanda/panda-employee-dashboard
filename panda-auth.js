/* panda-auth.js — POINTS-AUTH session shim for the Panda Points / referral portals.
 *
 * Loaded as the FIRST script in <head> of every page that talks to the employee-dashboard
 * Lambda (or its sibling panda-employee-api). It wraps window.fetch so that, for those two
 * API hosts only:
 *   - /admin-login and /employee-login responses: the session `token` is stored in
 *     sessionStorage BEFORE the page's own code sees the response;
 *   - every other call gets `Authorization: Bearer <token>`;
 *   - a 401 (AUTH_REQUIRED) clears the token and sends the user to this page's login page;
 *   - a 403 PASSWORD_CHANGE_REQUIRED (or a login that says must_change_password) sends the
 *     user to /change-password.html.
 * Logging out (the pages remove their own session keys) also drops the token.
 *
 * <script src="/panda-auth.js" data-login="/login.html" data-change="/change-password.html"></script>
 * The token is never sent to any other host, never logged, and never put in a URL.
 */
(function () {
  'use strict';
  if (window.__pandaAuthInstalled) { return; }
  window.__pandaAuthInstalled = true;

  var API_HOSTS = [
    'dfu3zr3dnrvgiiwa2yu77cz5fq0rqmth.lambda-url.us-east-2.on.aws',   // panda-employee-dashboard
    '4ytrdf6rpklojh5c52gxpf5iei0winqx.lambda-url.us-east-2.on.aws'    // panda-employee-api (sibling)
  ];
  var TOKEN_KEY = 'pandaSessionToken';
  var MUST_CHANGE_KEY = 'pandaMustChangePassword';
  var LEGACY_SESSION_KEYS = ['pandaAdmin', 'adminUser', 'adminData', 'pandaPoints', 'employeeData', 'pandaEmployee'];

  var me = document.currentScript;
  var LOGIN_URL = (me && me.getAttribute('data-login')) || '/login.html';
  var CHANGE_URL = (me && me.getAttribute('data-change')) || '/change-password.html';
  function safePath(v) { return (typeof v === 'string' && /^\/(?!\/)[A-Za-z0-9_\-./]*$/.test(v)) ? v : null; }
  try {   // on the change page, return to the login page the user actually came from
    if (samePath(CHANGE_URL, location.href)) {   // hoisted; .html-agnostic
      LOGIN_URL = safePath(new URLSearchParams(location.search).get('login')) || LOGIN_URL;
    }
  } catch (e) { /* ignore */ }

  function store() { try { return window.sessionStorage; } catch (e) { return null; } }
  function getToken() { var s = store(); return s ? s.getItem(TOKEN_KEY) : null; }
  function setToken(t) { var s = store(); if (s) { s.setItem(TOKEN_KEY, t); } }
  function clearToken() {
    var s = store();
    if (s) { Storage.prototype.removeItem.call(s, TOKEN_KEY); Storage.prototype.removeItem.call(s, MUST_CHANGE_KEY); }
  }

  // Amplify (pandaadmin.com) 301s /x.html -> /x, so compare paths without .html / index.
  function normPath(p) {
    return p.replace(/\.html$/, '').replace(/\/index$/, '/').replace(/(.)\/+$/, '$1');
  }
  function samePath(a, b) {
    try { return normPath(new URL(a, location.href).pathname) === normPath(new URL(b, location.href).pathname); }
    catch (e) { return false; }
  }
  function onLoginPage() { return samePath(location.href, LOGIN_URL); }
  function onChangePage() { return samePath(location.href, CHANGE_URL); }

  function goLogin() {
    clearToken();
    // the login pages auto-forward while these are set; leaving them causes a redirect loop
    var s = store();
    if (s) { LEGACY_SESSION_KEYS.forEach(function (k) { Storage.prototype.removeItem.call(s, k); }); }
    if (!onLoginPage()) { location.replace(LOGIN_URL); }
  }
  function goChange() {
    var s = store();
    if (s) { s.setItem(MUST_CHANGE_KEY, '1'); }
    if (!onChangePage()) {
      var q = '?login=' + encodeURIComponent(LOGIN_URL);
      if (!onLoginPage()) { q += '&next=' + encodeURIComponent(location.pathname); }
      location.replace(CHANGE_URL + q);
    }
  }

  function apiUrl(input) {
    var raw = (typeof input === 'string') ? input : (input && input.url);
    if (!raw) { return null; }
    try {
      var u = new URL(raw, location.href);
      return (u.protocol === 'https:' && API_HOSTS.indexOf(u.host) !== -1) ? u : null;
    } catch (e) { return null; }
  }

  // Logout on the pages = removing their own keys; take the token with them.
  try {
    var origRemove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (k) {
      origRemove.call(this, k);
      if (this === store() && LEGACY_SESSION_KEYS.indexOf(k) !== -1) { origRemove.call(this, TOKEN_KEY); }
    };
  } catch (e) { /* storage unavailable */ }

  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (!origFetch) { return; }

  window.fetch = function (input, init) {
    var u = apiUrl(input);
    if (!u) { return origFetch(input, init); }
    var path = u.pathname.replace(/\/+$/, '');
    var isLogin = (path === '/admin-login' || path === '/employee-login');
    init = init ? Object.assign({}, init) : {};
    var headers = new Headers(init.headers || ((typeof input !== 'string' && input.headers) ? input.headers : {}));
    headers.delete('Authorization');
    var tok = getToken();
    if (tok && !isLogin) { headers.set('Authorization', 'Bearer ' + tok); }
    init.headers = headers;
    init.credentials = 'omit';
    init.referrerPolicy = init.referrerPolicy || 'strict-origin';

    return origFetch(input, init).then(function (resp) {
      if (!isLogin && resp.status !== 401 && resp.status !== 403) { return resp; }
      return resp.text().then(function (txt) {
        var data = null;
        try { data = JSON.parse(txt); } catch (e) { data = null; }
        if (isLogin) {
          if (resp.ok && data && data.token) {
            clearToken();
            setToken(data.token);
            if (data.must_change_password) {
              var s = store(); if (s) { s.setItem(MUST_CHANGE_KEY, '1'); }
              // let the login page finish its own bookkeeping, then take over the navigation
              setTimeout(goChange, 150);
            }
          }
        } else if (resp.status === 401 && data && data.code === 'AUTH_REQUIRED') {
          setTimeout(goLogin, 0);
        } else if (resp.status === 403 && data && data.code === 'PASSWORD_CHANGE_REQUIRED') {
          setTimeout(goChange, 0);
        }
        return new Response(txt, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
      });
    });
  };

  window.PandaAuth = {
    token: getToken,
    logout: function () { clearToken(); },
    changeUrl: CHANGE_URL,
    loginUrl: LOGIN_URL
  };

  // A user who must change their password is held on the change page.
  try {
    var s0 = store();
    if (s0 && s0.getItem(MUST_CHANGE_KEY) === '1' && getToken() && !onChangePage() && !onLoginPage()) {
      goChange();
    }
  } catch (e) { /* ignore */ }
})();
