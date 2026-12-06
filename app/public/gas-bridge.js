// google.script.run -> fetch(/api/<fn>)
(function () {
  function runner(ok, fail, userObj) {
    var base = {
      withSuccessHandler: function (fn) { return runner(fn, fail, userObj); },
      withFailureHandler: function (fn) { return runner(ok, fn, userObj); },
      withUserObject: function (o) { return runner(ok, fail, o); }
    };
    return new Proxy(base, {
      get: function (t, name) {
        if (name in t) return t[name];
        return function () {
          var args = Array.prototype.slice.call(arguments);
          fetch('/api/' + encodeURIComponent(name), {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-Gallery-Call': '1' },
            body: JSON.stringify({ args: args })
          }).then(function (r) {
            if (r.status === 401) { location.href = '/login'; return new Promise(function () {}); }
            return r.json().catch(function () { return { error: 'The server answered ' + r.status + '.' }; }).then(function (j) {
              if (!r.ok || j.error) { var e = new Error(j.error || ('The server answered ' + r.status + '.')); e.name = 'ScriptError'; throw e; }
              if (ok) ok(j.result, userObj);
            });
          }).catch(function (e) { if (fail) fail(e, userObj); else console.error(e); });
        };
      }
    });
  }
  window.google = window.google || {};
  window.google.script = { run: runner(null, null, undefined), host: { close: function () {} } };
})();
