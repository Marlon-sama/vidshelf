"use strict";
(async () => {
  const $ = (s) => document.querySelector(s);
  const form = $("#form"), err = $("#err"), btn = $("#submit");
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  let setup = false;
  try {
    const a = await (await fetch("/api/auth")).json();
    if (a.authenticated) return location.reload();
    setup = a.setup;
    if (setup) {
      document.title = "VidShelf setup";
      $("#title").textContent = btn.textContent = "Create account";
      $("#intro").hidden = $("#repeatRow").hidden = false;
      form.password.autocomplete = "new-password";
      form.password.minLength = a.min_password;
      form.password.placeholder = `At least ${a.min_password} characters`;
      form.repeat.required = true;
    }
  } catch (_) { fail("Can't reach the server. Reload the page to try again."); }
  form.hidden = false;
  form.user.focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    if (setup && form.password.value !== form.repeat.value) return fail("The passwords don't match");
    btn.disabled = true;
    try {
      const r = await fetch(setup ? "/api/setup" : "/api/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user: form.user.value, password: form.password.value }),
      });
      if (r.ok) return location.reload();   // keeps the #search in the address
      const d = await r.json().catch(() => ({}));
      fail(d.error || "Something went wrong");
      if (!setup) { form.password.value = ""; form.password.focus(); }
    } catch (_) { fail("Can't reach the server"); }
    btn.disabled = false;
  });
})();
