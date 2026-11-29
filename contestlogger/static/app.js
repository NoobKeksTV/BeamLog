/* BeamLog Frontend – reines Vanilla-JS, keine Abhängigkeiten (offline-fähig). */
(() => {
  "use strict";

  // ------------------------------------------------------------ Zustand
  const S = {
    nick: localStorage.getItem("cl.nick") || "",
    quick: localStorage.getItem("cl.quick") === "1",  // Schnelleingabe (eine Zeile) – je Browser
    quickPos: localStorage.getItem("cl.quickPos") === "below" ? "below" : "above",  // Zeile über oder unter den Feldern
    adminToken: localStorage.getItem("cl.admin") || "",
    stationTokens: JSON.parse(localStorage.getItem("cl.stationTokens") || "{}"),
    contests: [],
    contestId: Number(localStorage.getItem("cl.contest")) || null,
    stationId: Number(localStorage.getItem("cl.station")) || null,
    qsos: [],
    ws: null,
    suggestions: [],
    suggestSel: -1,
    editingId: null,
    info: {},
    rig: {},
    locAuto: false,
    kst: { msgs: [], users: [], status: {}, tab: "local", dm: "", sid: null, unread: 0, unreadDm: 0, macros: [], seen: {} },
  };
  const POPUP = new URLSearchParams(location.search).get("popup") === "chat";
  if (POPUP) document.body.classList.add("popup");
  const BC = ("BroadcastChannel" in window) ? new BroadcastChannel("beamlog") : null;
  // ------------------------------------------------------------ Sprache
  // Schlüssel = deutscher Originaltext; Übersetzungen kommen aus /static/lang/<code>.json bzw. data/lang/<code>.json.
  let LANG = {};
  const t = (key, vars) => {
    let out = LANG[key] ?? key;
    if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
    return out;
  };
  window.t = t;
  async function loadLanguage() {
    const code = localStorage.getItem("cl.lang") || (navigator.language || "de").slice(0, 2).toLowerCase();
    LANG = {};
    if (code !== "de") {
      try { LANG = await (await fetch(`/api/lang/${code}`)).json(); } catch (_) { LANG = {}; }
    }
    document.documentElement.lang = code;
    translateDom(document.body);
  }
  const ORIG = new WeakMap();
  function translateDom(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentNode && !["SCRIPT", "STYLE", "TEMPLATE"].includes(n.parentNode.nodeName) && n.nodeValue.trim() ? 1 : 2) });
    const nodes = []; let n; while ((n = walker.nextNode())) nodes.push(n);
    for (const node of nodes) {
      const orig = ORIG.get(node) ?? node.nodeValue; ORIG.set(node, orig);
      const trimmed = orig.trim(); const tr = t(trimmed);
      if (tr !== trimmed) node.nodeValue = orig.replace(trimmed, tr);
    }
    root.querySelectorAll("[placeholder], [title]").forEach((e) => {
      for (const a of ["placeholder", "title"]) {
        if (!e.hasAttribute(a)) continue;
        const k = `__i18n_${a}`; const orig = e[k] ?? e.getAttribute(a); e[k] = orig;
        e.setAttribute(a, t(orig));
      }
    });
    document.querySelectorAll("template").forEach((tpl) => { tpl.content.querySelectorAll("*").forEach(() => {}); });
  }
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) n.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined) n.append(k.nodeType ? k : document.createTextNode(String(k)));
    return n;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const save = () => {
    localStorage.setItem("cl.nick", S.nick);
    localStorage.setItem("cl.admin", S.adminToken);
    localStorage.setItem("cl.stationTokens", JSON.stringify(S.stationTokens));
    if (S.contestId) localStorage.setItem("cl.contest", S.contestId);
    if (S.stationId) localStorage.setItem("cl.station", S.stationId);
  };

  // ------------------------------------------------------------ API
  async function api(method, url, body, opts = {}) {
    const headers = { "X-Nick": S.nick };
    if (S.adminToken) headers["X-Admin-Token"] = S.adminToken;
    const sid = opts.stationId ?? S.stationId;
    if (sid && S.stationTokens[sid]) headers["X-Station-Token"] = S.stationTokens[sid];
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const r = await fetch(url, { method, headers, body: payload });
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).detail || msg; } catch (_) { /* ignore */ }
      if (r.status === 403) authRejected(msg, headers, sid);
      throw new Error(msg);
    }
    return r.json();
  }
  // Der Server erkennt eine gespeicherte Anmeldung nicht (mehr) an – z. B. andere Datenbank nach einem Update in einen neuen
  // Ordner: verwerfen, damit Passwortfeld bzw. „Freischalten“ erscheinen, statt dass alles still scheitert
  function authRejected(msg, headers, sid) {
    const adminSent = !!headers["X-Admin-Token"] && S.adminToken === headers["X-Admin-Token"];
    if (msg === "Admin-Anmeldung erforderlich" && adminSent) {
      S.adminToken = ""; save();
      toast(t("Admin-Anmeldung gilt nicht mehr – bitte das Admin-Passwort erneut eingeben."), "err");
      renderAdmin(); renderStationBar();
    } else if (msg === "Station ist nicht freigeschaltet") {
      // der Server lässt Admin ODER Stationsschlüssel gelten – wurde abgelehnt, gilt keins von beiden
      if (adminSent) S.adminToken = "";
      if (sid && headers["X-Station-Token"] && S.stationTokens[sid] === headers["X-Station-Token"]) delete S.stationTokens[sid];
      save();
      toast(t("Freischaltung der Station gilt nicht mehr – bitte erneut freischalten."), "err");
      renderStationBar(); if (adminSent) renderAdmin();
    }
  }
  async function checkAuth() {
    if (!S.adminToken && !Object.keys(S.stationTokens).length) return;
    let r; try { r = await api("POST", "/api/auth/check", { stations: S.stationTokens }); } catch (_) { return; }
    const dropped = [];
    if (S.adminToken && !r.admin) { S.adminToken = ""; dropped.push(t("Admin")); }
    for (const [sid, ok] of Object.entries(r.stations || {})) if (!ok) { delete S.stationTokens[sid]; dropped.push(t("Station")); }
    if (!dropped.length) return;
    save();
    toast(t("Gespeicherte Anmeldung gilt auf diesem Server nicht mehr (z. B. neue Datenbank nach dem Update) – bitte neu anmelden bzw. Station freischalten."), "err");
  }
  const GET = (u) => api("GET", u);

  // ------------------------------------------------------------ UI-Helfer
  let toastTimer;
  function toast(msg, kind = "") {
    const t = $("#toast");
    t.textContent = msg; t.className = `toast ${kind}`;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 3500);
  }
  function modal(content, { closable = true } = {}) {
    const m = $("#modal"), box = $("#modal-box");
    box.innerHTML = ""; box.classList.remove("wide");
    box.append(content);
    m.classList.remove("hidden");
    box.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeModal));
    m.onclick = (e) => { if (e.target === m && closable) closeModal(); };
    const f = box.querySelector("[autofocus], input");
    if (f) setTimeout(() => f.focus(), 30);
    return box;
  }
  function closeModal() { $("#modal").classList.add("hidden"); $("#modal-box").innerHTML = ""; }
  const fromTpl = (id) => { const f = document.getElementById(id).content.cloneNode(true); const d = document.createElement("div"); d.append(f); translateDom(d); const out = document.createDocumentFragment(); while (d.firstChild) out.append(d.firstChild); return out; };
  const fmtTime = (ts) => ts ? ts.slice(11, 16) : "";
  const fmtDate = (ts) => ts ? `${ts.slice(8, 10)}.${ts.slice(5, 7)}.${ts.slice(0, 4)}` : "";
  const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
  function dayLabel(ts) {  // „Heute“, „Gestern“ oder „Sa, 03.05.2025“ (UTC-Datum)
    if (!ts) return ""; const d = ts.slice(0, 10); const now = new Date(); const today = now.toISOString().slice(0, 10);
    const y = new Date(now.getTime() - 864e5).toISOString().slice(0, 10);
    if (d === today) return t("Heute"); if (d === y) return t("Gestern");
    return `${t(WEEKDAYS[new Date(d + "T00:00:00Z").getUTCDay()])}, ${fmtDate(ts)}`;
  }
  // Trenner einfügen, wenn der Tag der Nachricht vom zuletzt gezeigten abweicht (Zustand am Container)
  function daySeparator(log, ts) {
    const d = (ts || "").slice(0, 10); if (!d || log.dataset.lastDay === d) return;
    log.dataset.lastDay = d; log.append(el("div", { class: "day" }, el("span", {}, dayLabel(ts))));
  }
  const pad3 = (n) => String(n ?? "").padStart(3, "0");
  const station = () => S.contests.flatMap((c) => c.stations).find((s) => s.id === S.stationId);
  const contest = () => S.contests.find((c) => c.id === S.contestId);
  const canLog = () => !!(S.stationId && (S.stationTokens[S.stationId] || S.adminToken));

  // ------------------------------------------------------------ Uhr
  function tickClock() {
    const d = new Date();
    $("#utc-time").textContent = d.toISOString().slice(11, 19);
    $("#utc-date").textContent = d.toISOString().slice(0, 10);
    const c = contest(); const cd = $("#countdown");
    if (c?.end_utc && c?.start_utc) {
      const start = Date.parse(c.start_utc), end = Date.parse(c.end_utc), now = d.getTime();
      const fmt = (ms) => { const m = Math.floor(ms / 60000); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`; };
      cd.textContent = now < start ? t("Start in {t}", { t: fmt(start - now) }) : now < end ? t("noch {t}", { t: fmt(end - now) }) : t("Contest beendet");
      cd.className = "tag " + (now < start ? "" : now < end ? "me" : "");
    } else cd.textContent = "";
  }
  setInterval(tickClock, 500); tickClock();

  // ------------------------------------------------------------ Tabs
  $$(".tabs button").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
  function showView(v) {
    $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
    $$(".view").forEach((s) => s.classList.toggle("active", s.id === `view-${v}`));
    if (v === "stats") { renderContest(); renderStats(); }
    if (v === "fulllog") renderFullLog();
    if (v === "admin") renderAdmin();
    if (v === "log") setTimeout(() => $(S.quick ? "#f-quick" : "#f-call").focus(), 20);
  }

  // ------------------------------------------------------------ Start
  async function boot() {
    S.info = await GET("/api/info");
    await loadLanguage();
    $("#version").textContent = "v" + S.info.version;
    $("#maint-blocked")?.classList.toggle("hidden", !S.info.maintainer_blocked);
    $$(".maint-only").forEach((e) => e.classList.toggle("hidden", !S.info.maintainer)); $$(".maint-hide").forEach((e) => e.classList.toggle("hidden", !!S.info.maintainer));
    if (S.info.maintainer && S.adminToken) archPoll(true);  // läuft noch ein Archiv-Import (z. B. nach Neuladen der Seite)?
    // Fußzeile mit Lizenz und Link zum Quellcode (GNU AGPLv3, Abschnitt 13: Quellcode für Nutzer über das Netz)
    $("#footer-text").replaceChildren(`${S.info.app} ${S.info.version} · ${S.info.copyright} · ${S.info.license} · `,
      el("a", { href: S.info.source_url, target: "_blank", rel: "noopener" }, t("Quellcode")));
    if (S.info.demo) setupDemo();
    await checkAuth();
    if (!S.info.admin_configured) await askSetup();
    if (!S.nick) await askNick();
    $("#nick-badge").textContent = S.nick;
    try { await loadContests(); } catch (err) { toast(t("Contests konnten nicht geladen werden: ") + err.message, "err"); }
    connectWs();  // Verbindung immer aufbauen, auch wenn Contest/Station nicht geladen werden konnten
    loadChat();
    loadKst();
    $(S.quick ? "#f-quick" : "#f-call").focus();
    checkUpdateBadge(); whatsNew();
  }
  // ------------------------------------------------------------ Demo-Instanz (BEAMLOG_DEMO=1)
  function setupDemo() {
    const d = S.info.demo;
    const left = () => {
      const min = Math.max(0, Math.round((Date.parse(d.next_reset_utc) - Date.now()) / 60000));
      return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
    };
    const when = el("span");
    const upd = () => { when.textContent = t("noch {t}", { t: left() }); };
    upd(); setInterval(upd, 60000);
    const bar = el("div", { id: "demo-banner", class: "demo-banner" },
      el("b", {}, "🧪 " + t("Demo-Instanz")), " · ",
      t("Admin- und Stations-Passwort:"), " ", el("code", {}, d.admin_password), " · ",
      t("alles wird täglich um {at} Uhr zurückgesetzt", { at: d.reset_at }), " (", when, ") · ",
      t("bitte keine echten Zugangsdaten eintragen"), " · ",
      el("a", { href: S.info.source_url + "/releases/latest", target: "_blank", rel: "noopener" }, t("BeamLog herunterladen")));
    $("header.topbar").after(bar);
    $("#admin-pw").value = d.admin_password;
    $("#admin-login-text").textContent = t("Demo: Das Admin-Passwort ist „{pw}“ – einfach auf Anmelden klicken.", { pw: d.admin_password });
    $("#admin-pw-form")?.closest(".card")?.querySelector("form")?.classList.add("hidden");
    $("#backup-info")?.closest(".card")?.classList.add("hidden");  // Demo: keine Backups
  }

  // ------------------------------------------------------------ Updates / Was ist neu
  async function checkUpdateBadge() {
    try { const u = await GET("/api/update/status"); S.update = u; const b = $("#update-badge"); b.classList.toggle("hidden", !u.available); if (u.available) b.textContent = `⬆ v${u.latest}`; } catch (_) { /* */ }
  }
  // Verwaltung: Unterbereiche (Contests & Stationen · Stationsdatenbank & Import · Server & Updates · Einstellungen)
  function showAdminTab(name) {
    localStorage.setItem("cl.atab", name);
    $$("#admin-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.atab === name));
    $$(".admin-sec").forEach((sec) => sec.classList.toggle("hidden", sec.dataset.asec !== name));
  }
  $$("#admin-tabs button").forEach((b) => b.addEventListener("click", () => showAdminTab(b.dataset.atab)));
  showAdminTab(localStorage.getItem("cl.atab") || "contest");
  $("#update-badge")?.addEventListener("click", () => { showView("admin"); showAdminTab("server"); setTimeout(() => $("#btn-upd-check")?.scrollIntoView({ block: "center" }), 100); });
  function changelogBox(entries, title) {
    const box = el("div", { class: "news" }, el("h3", {}, title));
    if (!entries.length) box.append(el("p", { class: "muted" }, t("Kein Änderungsprotokoll vorhanden (wird beim Release-Build erzeugt).")));
    for (const e of entries) {
      box.append(el("h4", {}, `v${e.version}${e.date ? " · " + e.date : ""}`));
      const ul = el("ul", {}); let sub = null;
      for (const ln of e.lines) {
        if (/^- /.test(ln)) { ul.append(el("li", {}, el("b", {}, ln.slice(2)))); sub = null; }          // Commit-Betreff
        else if (/^\s+- /.test(ln) && ul.lastChild) { if (!sub) { sub = el("ul", { class: "sub" }); ul.lastChild.append(sub); } sub.append(el("li", {}, ln.trim().slice(2))); }  // Unterpunkt
        else if (sub?.lastChild) sub.lastChild.append(" ", ln.trim());                                  // Fortsetzungszeile
        else if (ul.lastChild) ul.lastChild.append(" ", ln.trim());
      }
      box.append(ul);
    }
    box.append(el("div", { class: "row" }, el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Schließen"))));
    const m = modal(box); m.classList.add("wide"); return m;
  }
  async function whatsNew() {
    const seen = localStorage.getItem("cl.seenver"); const cur = S.info.version;
    if (!cur || seen === cur) return;
    localStorage.setItem("cl.seenver", cur);
    if (!seen) return;  // allererster Besuch: nichts anzeigen
    try { const r = await GET(`/api/changelog?since=${encodeURIComponent(seen)}`); if (r.entries.length) changelogBox(r.entries, t("Was ist neu in v{v}", { v: cur })); } catch (_) { /* */ }
  }
  $("#btn-upd-news")?.addEventListener("click", async () => { try { const r = await GET("/api/changelog"); changelogBox(r.entries, t("Neuigkeiten der letzten Versionen")); } catch (err) { toast(err.message, "err"); } });
  $("#btn-upd-check")?.addEventListener("click", async () => {
    const out = $("#upd-result"); out.textContent = t("Prüfe …");
    try {
      const r = await api("POST", "/api/update/check", {}); S.update = r;
      out.innerHTML = "";
      out.append(el("div", {}, r.available ? el("b", { class: "ok" }, t("Neue Version {v} verfügbar", { v: r.version })) : t("Aktuell: v{v} ist die neueste Version", { v: r.current }), r.published_at ? ` · ${fmtDate(r.published_at)}` : "", r.html_url ? [" · ", el("a", { href: r.html_url, target: "_blank" }, "GitHub")] : null),
        el("pre", { class: "notes" }, (r.body || "").slice(0, 3000)));
      $("#btn-upd-apply").classList.toggle("hidden", !(r.available && r.can_self_update));
      if (r.available && !r.frozen) out.append(el("div", { class: "warn" }, t("Quellcode-Installation: aktualisieren mit git pull && pip install -r requirements.txt, dann Dienst neu starten.")));
      if (r.available && r.frozen && !r.asset) out.append(el("div", { class: "warn" }, t("Kein Paket für diese Plattform im Release.")));
      checkUpdateBadge();
    } catch (err) { out.textContent = err.message; }
  });
  $("#btn-upd-apply")?.addEventListener("click", async () => {
    if (!confirm(t("Jetzt auf die neue Version aktualisieren? Der Server startet danach neu, alle Browser verbinden sich automatisch wieder."))) return;
    const out = $("#upd-result"); out.textContent = t("Update wird geladen …"); $("#btn-upd-apply").disabled = true;
    try { const r = await api("POST", "/api/update/apply", {}); out.textContent = t("Version {v} eingespielt – Server startet neu …", { v: r.version }); setTimeout(() => location.reload(), 8000); }
    catch (err) { out.textContent = err.message; $("#btn-upd-apply").disabled = false; }
  });
  $("#upd-auto")?.addEventListener("change", async (e) => { try { await api("POST", "/api/settings", { update_check: e.target.checked ? "1" : "0" }); } catch (err) { toast(err.message, "err"); } });

  function askSetup() {
    return new Promise((resolve) => {
      const box = modal(fromTpl("tpl-setup"), { closable: false });
      box.querySelector("#setup-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await api("POST", "/api/setup", { password: box.querySelector("#setup-pw").value });
          S.adminToken = r.token; save(); closeModal(); toast(t("Admin-Passwort gesetzt – du bist als Admin angemeldet."), "ok"); resolve();
        } catch (err) { toast(err.message, "err"); }
      });
    });
  }
  function askNick() {
    return new Promise((resolve) => {
      const box = modal(fromTpl("tpl-nick"), { closable: !!S.nick });
      box.querySelector("#nick-input").value = S.nick;
      box.querySelector("#nick-form").addEventListener("submit", (e) => {
        e.preventDefault();
        S.nick = box.querySelector("#nick-input").value.trim().slice(0, 24);
        if (!S.nick) return;
        save(); closeModal(); $("#nick-badge").textContent = S.nick;
        if (S.ws) { try { S.ws.close(); } catch (_) { /* */ } }
        resolve();
      });
    });
  }
  $("#nick-badge")?.addEventListener("click", () => settingsDialog());
  $("#settings-btn")?.addEventListener("click", () => settingsDialog());

  // ------------------------------------------------------------ Einstellungen (je Browser): Nutzername, Sprache, Schnelleingabe
  function settingsDialog() {
    const box = modal(fromTpl("tpl-settings"));
    const nick = box.querySelector("#set-nick"), lang = box.querySelector("#set-lang"), quick = box.querySelector("#set-quick"), pos = box.querySelector("#set-quickpos");
    nick.value = S.nick; quick.checked = S.quick; pos.value = S.quickPos;
    const showPos = () => pos.closest("label").classList.toggle("hidden", !quick.checked); showPos(); quick.addEventListener("change", showPos);
    fillLangSelect(lang);
    setTimeout(() => nick.focus(), 30);
    box.querySelector("#settings-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const n = nick.value.trim().slice(0, 24);
      if (!n) return nick.focus();
      const langChanged = lang.value && lang.value !== currentLang();
      if (n !== S.nick) {
        S.nick = n; save(); $("#nick-badge").textContent = S.nick;
        if (S.ws) { try { S.ws.close(); } catch (_) { /* */ } }  // neu verbinden, damit Chat und Nutzerliste den neuen Namen zeigen
      }
      S.quick = quick.checked; localStorage.setItem("cl.quick", S.quick ? "1" : "0");
      S.quickPos = pos.value === "below" ? "below" : "above"; localStorage.setItem("cl.quickPos", S.quickPos); applyQuickMode();
      closeModal();
      if ($("#view-log").classList.contains("active")) setTimeout(() => (S.quick ? Q : F.call).focus(), 30);
      if (langChanged) { localStorage.setItem("cl.lang", lang.value); location.reload(); return; }
      toast(t("Einstellungen gespeichert"), "ok");
    });
  }

  // ------------------------------------------------------------ Töne (WebAudio, keine Dateien nötig)
  const Sound = {
    on: localStorage.getItem("cl.sound") !== "off",
    ctx: null,
    ensure() { if (!this.ctx) { try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (_) { return null; } } if (this.ctx.state === "suspended") this.ctx.resume(); return this.ctx; },
    tone(freq, start, dur, type = "sine", gain = 0.18) {
      const c = this.ensure(); if (!c) return;
      const o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.value = freq; o.connect(g); g.connect(c.destination);
      const t = c.currentTime + start;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.start(t); o.stop(t + dur + 0.02);
    },
    last: {}, bootAt: Date.now(), quietUntil: 0,
    play(kind) {
      if (!this.on || POPUP) return;  // im ausgepoppten Chatfenster keine Töne – sonst klingt alles doppelt
      // Drossel: bei Nachrichtenschüben (z. B. Verlauf nach Neuverbinden, Import) nur ein Ton je Art pro 1,5 s,
      // und in den ersten Sekunden nach Seitenstart/Neuverbindung gar keine Hinweistöne
      const now = Date.now();
      if ((kind === "chat" || kind === "other") && (now - this.bootAt < 3000 || now < this.quietUntil)) return;
      const gap = kind === "chat" || kind === "other" ? 1500 : 250;
      if (now - (this.last[kind] || 0) < gap) return;
      this.last[kind] = now;
      if (kind === "qso") { this.tone(880, 0, 0.12); this.tone(1320, 0.1, 0.18); }          // Pling – QSO geloggt
      else if (kind === "dupe") { this.tone(220, 0, 0.18, "square", 0.12); this.tone(180, 0.2, 0.25, "square", 0.12); } // Brummen – Dupe
      else if (kind === "chat") { this.tone(1046, 0, 0.08); this.tone(1568, 0.09, 0.12); }   // Ping – Chat
      else if (kind === "other") { this.tone(660, 0, 0.06, "triangle", 0.08); }             // Tick – andere Station hat geloggt
      else if (kind === "error") { this.tone(300, 0, 0.15, "sawtooth", 0.1); }
    },
  };
  const renderSoundBtn = () => $("#sound-btn").classList.toggle("off", !Sound.on);
  renderSoundBtn();
  $("#sound-btn")?.addEventListener("click", () => { Sound.on = !Sound.on; localStorage.setItem("cl.sound", Sound.on ? "on" : "off"); renderSoundBtn(); if (Sound.on) Sound.play("chat"); });
  document.addEventListener("pointerdown", () => Sound.ensure(), { once: true });
  document.addEventListener("keydown", () => Sound.ensure(), { once: true });

  // ------------------------------------------------------------ QR-Code
  $("#qr-btn")?.addEventListener("click", () => {
    const local = ["localhost", "127.0.0.1", "::1"].includes(location.hostname);
    const url = local && S.info.public_url ? S.info.public_url : location.origin + "/";
    const box = modal(fromTpl("tpl-qr"));
    box.querySelector("#qr-img").src = `/api/qr.svg?text=${encodeURIComponent(url)}`;
    box.querySelector("#qr-url").textContent = url;
  });

  // ------------------------------------------------------------ Sprachauswahl
  const currentLang = () => localStorage.getItem("cl.lang") || (navigator.language || "de").slice(0, 2).toLowerCase();
  async function fillLangSelect(sel) {  // Auswahl im Einstellungsdialog; gewechselt wird beim Speichern (Seite lädt neu)
    let langs = [{ code: "de", name: "Deutsch" }];
    try { langs = await GET("/api/lang"); } catch (_) { /* */ }
    sel.innerHTML = "";
    const cur = currentLang();
    for (const l of langs) sel.append(el("option", { value: l.code, selected: l.code === cur ? 1 : null }, l.name));
    if (!langs.find((l) => l.code === cur)) sel.value = "de";
  }

  // ------------------------------------------------------------ Theme
  const applyTheme = () => { const t = localStorage.getItem("cl.theme"); if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
  applyTheme();
  $("#theme-btn")?.addEventListener("click", () => {
    const dark = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#0f1419";
    localStorage.setItem("cl.theme", dark ? "light" : "dark"); applyTheme();
  });

  // ------------------------------------------------------------ Contests / Stationen
  async function loadContests() {
    S.contests = await GET("/api/contests");
    if (!S.contests.find((c) => c.id === S.contestId)) {
      const active = S.contests.find((c) => !c.archived) || S.contests[0];
      S.contestId = active ? active.id : null;
    }
    const c = contest();
    // Station nur behalten, wenn es sie im gewählten Contest noch gibt (sonst bleibt nach dem Löschen des letzten Contests eine tote ID stehen)
    if (!c || !c.stations.find((s) => s.id === S.stationId)) S.stationId = c?.stations[0]?.id || null;
    save();
    renderStationBar();
    await loadQsos();
    renderScoreboard();
    sendStatus();
    if ($("#view-admin").classList.contains("active")) renderAdmin();
  }

  function renderStationBar() {
    const sc = $("#sel-contest"), ss = $("#sel-station");
    sc.innerHTML = "";
    for (const c of S.contests) sc.append(el("option", { value: c.id }, c.name + (c.archived ? t(" (Archiv)") : "")));
    if (!S.contests.length) sc.append(el("option", { value: "" }, t("– kein Contest – (Verwaltung)")));
    sc.value = S.contestId ?? "";
    ss.innerHTML = "";
    const c = contest();
    for (const s of c?.stations || []) ss.append(el("option", { value: s.id }, `${s.call} · ${s.band}`));
    if (!c?.stations?.length) ss.append(el("option", { value: "" }, t("– keine Station –")));
    ss.value = S.stationId ?? "";
    const st = station();
    if (S.kst.sid !== S.stationId && S.kst.sid !== undefined) loadKst();  // KST-Chat ist je Station
    if (S.chatContest !== undefined && S.chatContest !== S.contestId) loadChat();  // lokaler Chat ist je Contest
    if (S.opnoteSid !== S.stationId) { S.opnoteSid = S.stationId; loadOpnote(); }
    if (st && !st.has_password && !canLog()) autoUnlock(st);
    if (st) {
      const rig = S.rig[st.id];
      $("#station-meta").innerHTML = `${esc(st.locator)} · ${esc(st.mode)} · ${t("nächste Nr.")} <span class="serial-badge">${pad3(st.serial_next)}</span>` + (rig?.freq ? ` · 📻 ${esc(rig.freq)} MHz ${esc(rig.mode || "")}` : "");
      $("#f-nr-sent").value = pad3(st.serial_next);
      applyExchangeMode();
      const unlocked = canLog();
      $("#station-state").innerHTML = unlocked
        ? `<span class="tag me">🔓 ${t("freigeschaltet")}</span>`
        : `<button class="small unlock-btn" id="btn-unlock">🔒 ${t("Gesperrt – freischalten")}</button>`;
      $("#btn-unlock")?.addEventListener("click", () => showLock(st, true));
      $("#qso-form").querySelectorAll("input,button").forEach((i) => { if (i.id !== "f-nr-sent" && !i.closest("#lock-overlay")) i.disabled = !unlocked; });
      $("#hint-info").textContent = "";
      showLock(unlocked ? null : st);
    } else {
      $("#station-meta").textContent = "";
      $("#station-state").textContent = S.contests.length ? "" : t("Lege unter „Verwaltung“ einen Contest und eine Station an.");
      $("#qso-form").querySelectorAll("input,button").forEach((i) => { if (!i.closest("#lock-overlay")) i.disabled = true; });
      showLock(null);
    }
  }
  $("#sel-contest")?.addEventListener("change", async (e) => {
    S.contestId = Number(e.target.value) || null;
    S.stationId = contest()?.stations[0]?.id || null;
    save(); renderStationBar(); await loadQsos(); renderScoreboard(); sendStatus();
    if ($("#view-admin").classList.contains("active")) renderAdmin();  // Export-Karte folgt dem gewählten Contest
  });
  $("#sel-station")?.addEventListener("change", async (e) => {
    S.stationId = Number(e.target.value) || null;
    save(); renderStationBar(); await loadQsos(); renderScoreboard(); sendStatus();
    if (S.stationId && !canLog()) showLock(station(), true);
  });

  async function autoUnlock(st) {
    try {
      const r = await api("POST", `/api/stations/${st.id}/unlock`, { password: "" });
      S.stationTokens[st.id] = r.token; save(); renderStationBar(); renderQsos();
    } catch (_) { askUnlock(st); }
  }
  // Gesperrte Station: Hinweis mit Passwortfeld direkt über dem Eingabeformular (statt nur „freischalten“ oben)
  function showLock(st, focus = false) {
    const ov = $("#lock-overlay");
    if (!ov) return;
    ov.classList.toggle("hidden", !st);
    if (!st) return;
    if (ov.dataset.sid !== String(st.id)) {
      ov.dataset.sid = String(st.id);
      $("#lock-pw").value = S.info?.demo ? S.info.demo.station_password : "";
    }
    $("#lock-station").textContent = `${st.call} (${st.band})`;
    if (focus || document.activeElement === document.body || document.activeElement?.disabled) setTimeout(() => $("#lock-pw").focus(), 20);
  }
  async function unlockFromOverlay() {
    const st = station();
    if (!st) return;
    try {
      const r = await api("POST", `/api/stations/${st.id}/unlock`, { password: $("#lock-pw").value });
      S.stationTokens[st.id] = r.token; save(); $("#lock-pw").value = "";
      renderStationBar(); renderQsos(); toast(t("{call} freigeschaltet", { call: st.call }), "ok"); $(S.quick ? "#f-quick" : "#f-call").focus();
    } catch (err) {
      toast(err.message, "err");
      const box = $("#lock-overlay .lock-box"); box.classList.remove("shake"); void box.offsetWidth; box.classList.add("shake");
      $("#lock-pw").select();
    }
  }
  $("#lock-btn")?.addEventListener("click", unlockFromOverlay);
  $("#lock-pw")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); unlockFromOverlay(); } });

  function askUnlock(st) {
    if (!st) return;
    if (!st.has_password) return autoUnlock(st);
    const box = modal(fromTpl("tpl-unlock"));
    box.querySelector(".st-name").textContent = `${st.call} (${st.band})`;
    if (S.info.demo) box.querySelector("#unlock-pw").value = S.info.demo.station_password;
    box.querySelector("#unlock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const r = await api("POST", `/api/stations/${st.id}/unlock`, { password: box.querySelector("#unlock-pw").value });
        S.stationTokens[st.id] = r.token; save(); closeModal(); renderStationBar(); renderQsos(); toast(t("{call} freigeschaltet", { call: st.call }), "ok"); $(S.quick ? "#f-quick" : "#f-call").focus();
      } catch (err) { toast(err.message, "err"); }
    });
  }

  // ------------------------------------------------------------ QSOs
  async function loadQsos() {
    if (!S.stationId) { S.qsos = []; renderQsos(); renderKpis(null); return; }
    try { S.qsos = await GET(`/api/stations/${S.stationId}/qsos`); }
    catch (err) { if (/not found|404/i.test(err.message)) { S.stationId = null; save(); S.qsos = []; renderStationBar(); renderQsos(); renderKpis(null); return; } throw err; }
    renderQsos();
    renderKpis();
    const m = makeMap("map-log"); if (m) { drawQsoDots(m, S.qsos); updateLogMap(); }
    if ($("#view-fulllog").classList.contains("active")) renderFullLog();
    if ($("#view-stats").classList.contains("active")) renderStats();
  }

  function qsoRow(q, full) {
    const tr = el("tr", { class: q.dupe ? "dupe" : "" });
    const cells = full
      ? [q.serial_sent, fmtDate(q.ts_utc), fmtTime(q.ts_utc), q.call, q.rst_sent, pad3(q.serial_sent), q.rst_rcvd, q.serial_rcvd, q.exch_rcvd || "", q.locator, q.km, q.bearing, q.points, q.country, q.mode, q.freq || "", q.comment, q.logged_by]
      : [fmtTime(q.ts_utc), q.call, hasSerial() ? `${q.rst_sent} ${pad3(q.serial_sent)}` : q.rst_sent, `${q.rst_rcvd} ${hasSerial() ? q.serial_rcvd : ""}${q.exch_rcvd ? " " + q.exch_rcvd : ""}`.trim(), q.locator, q.km, q.bearing, q.points, q.country, q.logged_by];
    cells.forEach((c, i) => tr.append(el("td", { class: typeof c === "number" ? "num" : "" }, c)));
    if (q.dupe) tr.title = t("Doppel-QSO (0 Punkte)");
    const act = el("td", { class: "actions" });
    if (canLog()) {
      act.append(el("button", { class: "ghost", title: "Bearbeiten", onclick: () => editQso(q) }, "✎"), " ",
        el("button", { class: "ghost danger", title: "Löschen", onclick: () => deleteQso(q) }, "✕"));
    }
    tr.append(act);
    return tr;
  }
  function renderQsos() {
    const tb = $("#qso-table tbody"); tb.innerHTML = "";
    const f = $("#log-search").value.trim().toUpperCase();
    // Bereits gearbeitetes Rufzeichen im Eingabefeld: Liste auf dessen QSOs filtern (Suchfeld hat Vorrang)
    const dupe = !f && S.dupeFilter;
    const list = dupe ? S.qsos.filter((q) => q.core_call === S.dupeFilter)
      : S.qsos.filter((q) => !f || q.call.includes(f) || q.locator.includes(f) || (q.comment || "").toUpperCase().includes(f));
    if (dupe) tb.append(el("tr", { class: "filter-note" }, el("td", { colspan: 11 }, t("Gefiltert: {n} QSO(s) mit {call} – Feld leeren zeigt wieder alle", { n: list.length, call: S.dupeFilter }))));
    list.slice(0, 60).forEach((q) => { const tr = qsoRow(q, false); if (dupe) tr.classList.add("match"); tb.append(tr); });
    $("#qso-count").textContent = S.qsos.length;
  }
  $("#log-search")?.addEventListener("input", renderQsos);
  function renderFullLog() {
    const tb = $("#full-table tbody"); tb.innerHTML = "";
    const f = $("#full-search").value.trim().toUpperCase();
    const list = S.qsos.filter((q) => !f || q.call.includes(f) || q.locator.includes(f) || (q.comment || "").toUpperCase().includes(f));
    list.forEach((q) => tb.append(qsoRow(q, true)));
    $("#full-count").textContent = `${list.length} / ${S.qsos.length}`;
  }
  $("#full-search")?.addEventListener("input", renderFullLog);

  // ---- Log-Prüfung (Pflicht vor dem EDI-Export)
  // Log-Prüfung einer Station (Standard: die gewählte); aus der Verwaltung mit beliebiger Station, ohne die aktive Station zu wechseln
  async function runCheck(opts = {}) {
    const st = opts.station || station(); if (!st) return toast(t("Keine Station gewählt"), "err");
    let res; try { res = await GET(`/api/stations/${st.id}/check`); } catch (err) { return toast(err.message, "err"); }
    const qsosOf = async () => (st.id === S.stationId ? S.qsos : await GET(`/api/stations/${st.id}/qsos`));
    // Vergleichsansicht: je QSO-Befund eine Zeile Feld · geloggt · erwartet; Kopfdaten und Allgemeines kompakt darunter
    const all = [...res.errors.map((x) => ({ ...x, lvl: "err" })), ...res.warnings.map((x) => ({ ...x, lvl: "warn" }))];
    const perQso = all.filter((x) => x.qso_id).sort((a, b) => (a.serial || 0) - (b.serial || 0) || (a.lvl === "err" ? -1 : 1));
    const general = all.filter((x) => !x.qso_id);
    const state = { lvl: "all", field: "" };
    const counts = {}; perQso.forEach((x) => { const f = x.field || t("Sonstiges"); counts[f] = (counts[f] || 0) + 1; });
    const chips = el("div", { class: "chk-chips" });
    const tbody = el("tbody");
    const renderRows = () => {
      tbody.innerHTML = "";
      const rows = perQso.filter((x) => (state.lvl === "all" || x.lvl === state.lvl) && (!state.field || (x.field || t("Sonstiges")) === state.field));
      for (const x of rows) tbody.append(el("tr", { class: `chk-${x.lvl}`, title: x.msg, onclick: async () => { const q = (await qsosOf()).find((q) => q.id === x.qso_id); closeModal(); if (q) editQso(q, { fix: x.fix, field: x.field, onSaved: () => runCheck(opts) }); } },
        el("td", { class: "lvl" }, x.lvl === "err" ? "✖" : "⚠"), el("td", { class: "num" }, x.serial ? pad3(x.serial) : ""), el("td", {}, x.ts ? fmtTime(x.ts) : ""),
        el("td", {}, el("b", {}, x.call || "")), el("td", { class: "fld" }, x.field || "–"),
        el("td", { class: "ist" }, x.logged || (x.field ? "" : x.msg)), el("td", { class: "soll" }, x.expected || "", x.fix ? el("div", { class: "fix" }, "✎ " + t("Vorschlag: {v}", { v: Object.values(x.fix).join(", ") })) : null)));
      if (!rows.length) tbody.append(el("tr", {}, el("td", { colspan: 7, class: "muted" }, perQso.length ? t("Keine Befunde in dieser Auswahl.") : t("Alle QSOs ohne Befund."))));
      chips.querySelectorAll("button").forEach((b) => b.classList.toggle("active", (b.dataset.lvl && b.dataset.lvl === state.lvl) || (b.dataset.field !== undefined && b.dataset.field === state.field)));
    };
    const chip = (label, attrs, onclick) => el("button", { type: "button", class: "chip", ...attrs, onclick: () => { onclick(); renderRows(); } }, label);
    chips.append(chip(`${t("Alle")} ${perQso.length}`, { "data-lvl": "all" }, () => { state.lvl = "all"; state.field = ""; }),
      chip(`✖ ${t("Fehler")} ${perQso.filter((x) => x.lvl === "err").length}`, { "data-lvl": "err" }, () => { state.lvl = "err"; }),
      chip(`⚠ ${t("Hinweise")} ${perQso.filter((x) => x.lvl === "warn").length}`, { "data-lvl": "warn" }, () => { state.lvl = "warn"; }),
      el("span", { class: "sep" }),
      ...Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([f, n]) => chip(`${f} ${n}`, { "data-field": f }, () => { state.field = state.field === f ? "" : f; })));
    const table = el("div", { class: "table-wrap chk-table" }, el("table", { class: "compact" },
      el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, t("Nr")), el("th", {}, "UTC"), el("th", {}, t("Rufzeichen")), el("th", {}, t("Feld")), el("th", {}, t("geloggt")), el("th", {}, t("erwartet / Vergleich")))), tbody));
    const list = el("div", {}, perQso.length ? chips : null, perQso.length ? table : null);
    if (general.length) list.append(el("details", { class: "chk-general", open: general.some((x) => x.lvl === "err") ? 1 : null },
      el("summary", {}, `${t("Kopfdaten & Allgemeines")} (${general.filter((x) => x.lvl === "err").length} ${t("Fehler")}, ${general.filter((x) => x.lvl === "warn").length} ${t("Hinweise")})`),
      el("ul", {}, general.map((x) => el("li", { class: `chk-${x.lvl}` }, `${x.lvl === "err" ? "✖" : "⚠"} ${x.msg}`)))));
    if (res.lookup) list.append(el("div", { class: "muted small", style: "margin-top:6px" }, res.lookup.provider === "none" ? t("Online-Abgleich (HamQTH/QRZ) aus – in der Verwaltung einrichten, dann werden Rufzeichen und Locator automatisch gegengeprüft.") : t("Online-Abgleich: {p}, {n} Rufzeichen neu abgefragt.", { p: res.lookup.provider, n: res.lookup.checked_now })));
    setTimeout(renderRows, 0);
    const dl = (force) => { window.location.href = `/api/stations/${st.id}/export.edi?nick=${encodeURIComponent(S.nick)}${force ? "&force=1" : ""}`; };
    const buttons = el("div", { class: "row", style: "margin-top:10px" });
    if (res.ok) buttons.append(el("button", { type: "button", class: "primary", onclick: () => { closeModal(); dl(false); } }, t("EDI herunterladen")));
    else if (S.adminToken) buttons.append(el("button", { type: "button", class: "ghost danger", onclick: () => { if (confirm(t("Mit Fehlern exportieren? Der Auswerter wird diese QSOs wahrscheinlich streichen."))) { closeModal(); dlForce(); } } }, t("Trotzdem exportieren (Admin)")));
    buttons.append(el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Schließen")));
    const dlForce = async () => {
      const r = await fetch(`/api/stations/${st.id}/export.edi?force=1&nick=${encodeURIComponent(S.nick)}`, { headers: { "X-Admin-Token": S.adminToken } });
      const blob = await r.blob(); const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${st.call.replace("/", "-")}_${st.band}.edi`; a.click();
    };
    modal(el("div", {},
      el("h3", {}, t("Log-Prüfung {call} {band} – {n} QSOs", { call: st.call, band: st.band, n: res.qsos })),
      res.ok ? el("p", { class: "check-ok" }, t("✔ Keine Fehler{w} – das Log kann abgegeben werden.", { w: res.warnings.length ? ", " + res.warnings.length + " " + t("Hinweise") : "" }))
             : el("p", { class: "hint warn" }, t("✖ {e} Fehler, {w} Hinweise – Fehler vor dem Export beheben. Klick auf eine Zeile öffnet das QSO.", { e: res.errors.length, w: res.warnings.length })),
      list, buttons)).classList.add("wide");
  }
  $("#btn-check")?.addEventListener("click", () => runCheck());

  function renderKpis(summary) {
    const box = $("#kpis");
    const valid = S.qsos.filter((q) => !q.dupe);
    const sc = scoreOf(valid); const pts = sc.points;
    const squares = new Set(valid.map((q) => q.square).filter(Boolean)).size;
    const odx = valid.reduce((a, q) => (q.km > (a?.km || 0) ? q : a), null);
    const hourAgo = Date.now() - 3600e3;
    const rate = S.qsos.filter((q) => Date.parse(q.ts_utc) > hourAgo).length;
    box.innerHTML = "";
    if (!S.stationId) return;
    const k = (v, l, cls = "") => el("span", { class: `st ${cls}` }, el("b", {}, v), l);
    const ptsEl = k(sc.score.toLocaleString("de"), t("Punkte"), "score"); ptsEl.title = scoringLabel(contest()) + (sc.multiplier != null ? ` – ${pts.toLocaleString("de")} × ${sc.multiplier}` : "");
    box.append(k(valid.length, t("QSOs")), ptsEl, k(squares, t("Großfelder")),
      k(valid.length ? Math.round(pts / valid.length) : 0, t("Ø km")), k(rate, t("QSOs / letzte h")), k(S.qsos.length - valid.length, t("Dupes")),
      k(odx ? `${odx.call} ${odx.km} km` : "–", "ODX", "odx"));
    if (hasDok()) box.append(k(new Set(valid.map((q) => q.exch_rcvd).filter(Boolean)).size, t("DOKs")));
  }

  // ---- Eingabeformular
  const F = { call: $("#f-call"), rs: $("#f-rst-sent"), ns: $("#f-nr-sent"), rr: $("#f-rst-rcvd"), nr: $("#f-nr-rcvd"), dok: $("#f-dok"), loc: $("#f-loc"), cmt: $("#f-comment") };
  const order = [F.call, F.rs, F.rr, F.nr, F.dok, F.loc, F.cmt];
  const Q = $("#f-quick");  // Schnelleingabe: eine Zeile für alles (quickentry.js)
  // Austausch des Contests: "serial" (Nummer), "dok" (DOK/OV, z. B. Köln-Aachen-Contest) oder "serial_dok" (beides)
  const exchangeMode = () => contest()?.exchange || "serial";
  // Wertung des Contests: "km" | "fixN" [ "*squares" | "*doks" | "*squares_doks" ] – wie contestlogger/scoring.py
  function scoringOf(c) { const m = /^(km|fix(\d+))(?:\*(squares|doks|squares_doks))?$/.exec((c?.scoring || "km").toLowerCase()); return m ? { points: m[1].startsWith("fix") ? "fix" : "km", fixed: Number(m[2] || 0), mult: m[3] || "" } : { points: "km", fixed: 0, mult: "" }; }
  function scoreOf(valid, c = contest()) {  // {points, multiplier, score} aus gültigen QSOs
    const sc = scoringOf(c); const pts = valid.reduce((a, q) => a + (q.points || 0), 0);
    if (!sc.mult) return { points: pts, multiplier: null, score: pts };
    const squares = new Set(valid.map((q) => q.square).filter(Boolean)).size, doks = new Set(valid.map((q) => q.exch_rcvd).filter(Boolean)).size;
    const n = (sc.mult.includes("squares") ? squares : 0) + (sc.mult.includes("doks") ? doks : 0); const mult = n ? Math.max(1, n) : 0;
    return { points: pts, multiplier: mult, score: pts * mult };
  }
  const scoringLabel = (c) => { const sc = scoringOf(c); return (sc.points === "km" ? t("1 Punkt je km") : t("{n} Punkte je QSO", { n: sc.fixed })) + ({ "": "", squares: " × " + t("Großfelder"), doks: " × " + t("DOKs"), squares_doks: " × (" + t("Großfelder") + " + " + t("DOKs") + ")" })[sc.mult]; };
  const hasDok = () => exchangeMode().includes("dok");
  const hasSerial = () => exchangeMode() !== "dok";
  const firstRcvd = () => (hasSerial() ? F.nr : F.dok);  // erstes Feld nach dem Rufzeichen
  function applyExchangeMode() {
    const form = $("#qso-form"); form.classList.remove("x-serial", "x-dok", "x-serial_dok"); form.classList.add("x-" + exchangeMode());
    F.dok.parentElement.classList.toggle("hidden", !hasDok());
    F.nr.parentElement.classList.toggle("hidden", !hasSerial()); F.ns.parentElement.classList.toggle("hidden", !hasSerial());
    applyQuickMode();
  }

  function clearForm() {
    F.call.value = ""; F.rs.value = "59"; F.rr.value = "59"; F.nr.value = ""; F.dok.value = ""; F.loc.value = ""; F.cmt.value = "";
    S.locAuto = false; F.loc.classList.remove("auto"); F.dok.classList.remove("auto");
    S.editingId = null; $("#qso-form button.primary").textContent = t("Loggen ⏎");
    Q.value = ""; S.quickRes = null; S.quickBase = emptyQuick();
    hideSuggest(); updateHints(); (S.quick ? Q : F.call).focus();
  }
  $("#btn-clear")?.addEventListener("click", clearForm);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("#modal").classList.contains("hidden")) closeModal();
      else if ($("#view-log").classList.contains("active")) clearForm();
    }
  });

  // Enter, Leertaste und Tab gehen nur über die nötigen Felder: Rufzeichen -> Nr erh. (-> DOK) -> Locator -> Kommentar;
  // RST geg./erh. sind mit 59 vorbelegt und nur per Klick erreichbar (tabindex -1 im HTML).
  const steps = () => [F.call, F.nr, F.dok, F.loc, F.cmt].filter((f) => !f.parentElement.classList.contains("hidden"));
  function nextStep(inp) { const s = steps(); const i = s.indexOf(inp); return i < 0 ? firstRcvd() : s[i + 1] || F.call; }
  // Enter springt weiter; wenn Call + Locator vorhanden und man im letzten Pflichtfeld ist, wird geloggt.
  order.forEach((inp) => {
    inp.addEventListener("keydown", (e) => {
      if (inp === F.call && !$("#suggest").classList.contains("hidden")) {
        if (e.key === "ArrowDown") { e.preventDefault(); moveSuggest(1); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); moveSuggest(-1); return; }
        if ((e.key === "Enter" || e.key === "Tab") && S.suggestSel >= 0) { e.preventDefault(); applySuggest(S.suggestions[S.suggestSel]); return; }
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const ready = F.call.value.trim().length >= 3 && F.loc.value.trim().length >= 4;
        const dokOk = !hasDok() || F.dok.value.trim() || inp === F.dok;
        if (ready && dokOk && (inp === F.loc || inp === F.cmt || inp === F.nr || inp === F.dok)) submitQso();
        else nextStep(inp).focus();
      }
      // Leertaste springt wie Enter und Tab nur über die nötigen Felder (im Kommentar bleibt sie ein Leerzeichen)
      if (e.key === " " && inp !== F.cmt) {
        e.preventDefault();
        if (inp === F.call) lookupCall();
        nextStep(inp).focus();
      }
    });
  });
  F.call.addEventListener("input", () => {
    F.call.value = F.call.value.toUpperCase();
    if (S.locAuto) { F.loc.value = ""; S.locAuto = false; F.loc.classList.remove("auto"); }
    fetchSuggest(); updateHints();
    clearTimeout(lookupTimer); lookupTimer = setTimeout(lookupCall, 150);
  });
  F.loc.addEventListener("input", () => { F.loc.value = F.loc.value.toUpperCase(); updateHints(); });
  F.dok.addEventListener("input", () => { F.dok.value = F.dok.value.toUpperCase().replace(/\s+/g, ""); });
  F.call.addEventListener("blur", () => setTimeout(hideSuggest, 150));
  F.nr.addEventListener("blur", () => { if (/^\d+$/.test(F.nr.value)) F.nr.value = pad3(Number(F.nr.value)); });

  // ---- Schnelleingabe: alles in eine Zeile („DL1ABC JO31AA 012 57 G01“, beliebige Reihenfolge) – oder in mehreren
  // Schritten: Enter übernimmt das Getippte ins QSO und leert die Zeile; sobald alles Nötige da ist (Rufzeichen, Locator,
  // Nr erh. bzw. DOK erh.), loggt Enter. Enter auf leerer Zeile loggt auch ohne Nr erh. Die Zeile füllt live die normalen
  // Felder (die sich weiter von Hand korrigieren lassen); eigene Angaben (RST geg., Nr geg.) bleiben unberührt.
  // Ein/aus und Position (über/unter den Feldern) je Browser über ⚙ Einstellungen.
  const emptyQuick = () => ({ call: "", locator: "", serial: "", rst: "", dok: "", comment: "" });
  S.quickBase = emptyQuick();  // schon mit Enter übernommene (oder von Hand in die Felder getippte) Angaben
  function applyQuickMode() {
    const row = $("#quick-row"), fields = $("#qso-form .fields");
    // nur umhängen, wenn sich die Position ändert – jedes Umhängen nimmt dem Eingabefeld den Fokus
    if (S.quickPos === "below" && fields.nextElementSibling !== row) fields.after(row);
    else if (S.quickPos !== "below" && row.nextElementSibling !== fields) fields.before(row);
    row.classList.toggle("below", S.quickPos === "below");
    row.classList.toggle("hidden", !S.quick);
    $("#qso-form").classList.toggle("quick", S.quick);
    Q.placeholder = hasDok() ? (hasSerial() ? "DL1ABC JO31AA 012 57 G01" : "DL1ABC JO31AA G01 57") : "DL1ABC JO31AA 012 57";
    renderQuick();
  }
  function applyQuick() {
    const st = station() || {}, b = S.quickBase;
    const r = BeamQuick.parse(Q.value, { mode: st.mode, serial: hasSerial(), dok: hasDok(), haveSerial: !!b.serial, haveRst: !!b.rst });
    // Neues aus der Zeile ersetzt das Übernommene im selben Feld (Korrektur), der Kommentar wird ergänzt
    const m = { call: r.call || b.call, locator: r.locator || b.locator, serial: r.serial || b.serial, rst: r.rst || b.rst,
      dok: r.dok || b.dok, comment: [b.comment, r.comment].filter(Boolean).join(" ") };
    const callChanged = F.call.value !== m.call;
    F.call.value = m.call;
    if (m.locator) { F.loc.value = m.locator; S.locAuto = false; F.loc.classList.remove("auto"); }
    else if (!S.locAuto || callChanged) { F.loc.value = ""; S.locAuto = false; F.loc.classList.remove("auto"); }
    if (m.dok) { F.dok.value = m.dok; F.dok.classList.remove("auto"); }
    else if (!F.dok.classList.contains("auto") || callChanged) { F.dok.value = ""; F.dok.classList.remove("auto"); }
    F.nr.value = m.serial; F.rr.value = m.rst || "59"; F.cmt.value = m.comment;
    if (callChanged) { clearTimeout(lookupTimer); hideAltLocs(); if (m.call.length >= 3) lookupTimer = setTimeout(lookupCall, 150); }
    S.quickRes = { ...m, notes: r.notes };
    updateHints(); sendTyping();
    return S.quickRes;
  }
  function quickFromFields() {  // Felder von Hand geändert: zählt als übernommen
    S.quickBase = { call: F.call.value.trim().toUpperCase(), locator: S.locAuto ? "" : F.loc.value.trim().toUpperCase(), serial: F.nr.value.trim(),
      rst: F.rr.value.trim() === "59" ? "" : F.rr.value.trim(), dok: F.dok.classList.contains("auto") ? "" : F.dok.value.trim().toUpperCase(), comment: F.cmt.value.trim() };
    S.quickRes = { ...S.quickBase, notes: [] };
  }
  const quickMissing = (full) => [
    F.call.value.trim().length < 3 && t("Rufzeichen"),
    full && hasSerial() && !F.nr.value.trim() && t("Nr erh."),
    hasDok() && !F.dok.value.trim() && t("DOK erh."),
    F.loc.value.trim().length < 4 && t("Locator"),
  ].filter(Boolean);
  function hideAltLocs() { $("#hint-altloc").classList.add("hidden"); }
  function renderQuick() {
    const box = $("#quick-parsed"); if (!box) return;
    box.innerHTML = "";
    if (!S.quick) return;
    const r = S.quickRes;
    if (!r || (!Q.value.trim() && !Object.values(S.quickBase).some(Boolean))) {
      box.append(t("Erkannt werden Rufzeichen, Locator, Nr erh., RST erh. (51–59, CW 511–599; sonst „r44“) und DOK – Reihenfolge egal; Enter übernimmt und loggt, sobald alles da ist."));
      return;
    }
    const chip = (label, val, cls = "") => box.append(el("span", { class: "qp " + cls }, el("b", {}, label), val));
    chip(t("Rufzeichen"), F.call.value || "–", F.call.value ? "" : "miss");
    if (hasSerial()) chip(t("Nr erh."), F.nr.value || "–", F.nr.value ? "" : "miss");
    chip(t("RST erh."), F.rr.value + (r.rst ? "" : " " + t("(Standard)")));
    if (hasDok()) chip(t("DOK erh."), F.dok.value || "–", F.dok.value ? (F.dok.classList.contains("auto") ? "auto" : "") : "miss");
    chip(t("Locator"), F.loc.value || "–", F.loc.value ? (S.locAuto ? "auto" : "") : "miss");
    if (F.cmt.value) chip(t("Kommentar"), F.cmt.value);
    for (const n of r.notes) if (n.kind === "ambiguous") chip("⚠", t("{a} / {b}: RST oder Nummer? Eindeutig mit r57 bzw. #12", { a: n.values[0], b: n.values[1] }), "warn");
    const miss = quickMissing(true);
    box.append(el("span", { class: "qp-state" }, miss.length ? t("Enter übernimmt – noch fehlt: {f}", { f: miss.join(", ") }) : t("Enter loggt")));
  }
  Q.addEventListener("input", applyQuick);
  Q.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const typed = Q.value.trim() !== "";
    applyQuick();
    if (typed) { const { notes, ...m } = S.quickRes; S.quickBase = m; Q.value = ""; }  // übernehmen, Zeile frei für den nächsten Teil
    if (F.call.value.trim().length >= 3 && F.loc.value.trim().length < 4) await lookupCall();  // Locator aus der Stationsdatenbank abwarten
    renderQuick();
    // mit Eingabe: loggen, wenn alles da ist (auch Nr erh.); auf leerer Zeile genügt das Nötigste
    const miss = quickMissing(typed);
    if (!miss.length) return submitQso();
    if (!typed) toast(t("Schnelleingabe: es fehlt noch {f}", { f: miss.join(", ") }), "err");
  });
  [F.call, F.nr, F.rr, F.dok, F.loc, F.cmt].forEach((f) => f.addEventListener("input", () => {
    if (!S.quick) return;
    Q.value = ""; quickFromFields(); renderQuick();  // von Hand korrigiert: Zeile ist damit übernommen
  }));
  applyQuickMode();

  const coreOf = (call) => (call || "").trim().toUpperCase().replace(/-.*$/, "").split("/").filter((p) => !["P", "M", "MM", "AM", "QRP"].includes(p) && !/^\d+$/.test(p)).sort((a, b) => b.length - a.length)[0] || "";
  function setAutoLocator(loc) {
    // Locator aus der Stationsdatenbank übernehmen, solange der Operator nichts eigenes eingetragen hat
    if (!loc || (F.loc.value && !S.locAuto)) return;
    if (F.loc.value !== loc) { F.loc.value = loc; S.locAuto = true; F.loc.classList.add("auto"); updateHints(); }
  }
  let lookupTimer;
  async function lookupCall() {
    const call = F.call.value.trim();
    if (call.length < 3) return;
    try {
      const r = await GET(`/api/lookup?call=${encodeURIComponent(call)}`);
      if (call !== F.call.value.trim()) return;
      if (r && r.dok && hasDok() && !F.dok.value) { F.dok.value = r.dok; F.dok.classList.add("auto"); }
      if (r && r.locator) { setAutoLocator(r.locator); showAltLocators(r.locator, r.alt_locators || []); if (r.source !== "local") toast(`${r.call}: ${r.locator}${r.name ? " · " + r.name : ""} (${r.source === "hamqth" ? "HamQTH" : "QRZ"})`); }
      else { showAltLocators("", []); if (r && r.source === "error") toast(r.error, "err"); }
    } catch (_) { /* */ }
  }
  function showAltLocators(main, alts) {
    // Mehrere bekannte Standorte (z. B. Portabel-QTHs): als anklickbare Auswahl unter dem Formular
    const box = $("#hint-altloc"); box.innerHTML = "";
    const all = [main, ...alts].filter((x, i, a) => x && a.indexOf(x) === i);
    if (all.length < 2) return box.classList.add("hidden");
    box.append(t("Standorte") + ": ");
    for (const l of all) box.append(el("button", { type: "button", class: "ghost small" + (l === F.loc.value.trim() ? " active" : ""), onclick: () => { F.loc.value = l; S.locAuto = false; F.loc.classList.remove("auto"); updateHints(); showAltLocators(main, alts); F.loc.focus(); } }, l), " ");
    box.classList.remove("hidden");
  }
  F.loc.addEventListener("input", () => { S.locAuto = false; F.loc.classList.remove("auto"); });
  F.call.addEventListener("blur", lookupCall);

  let suggestTimer;
  function fetchSuggest() {
    clearTimeout(suggestTimer);
    const q = F.call.value.trim();
    if (q.length < 2) return hideSuggest();
    suggestTimer = setTimeout(async () => {
      try {
        S.suggestions = await GET(`/api/suggest?q=${encodeURIComponent(q)}&station=${S.stationId || ""}`);
        renderSuggest();
      } catch (_) { /* offline */ }
    }, 120);
  }
  function renderSuggest() {
    const box = $("#suggest"); box.innerHTML = ""; S.suggestSel = -1;
    const exact = S.suggestions.find((s) => s.call === coreOf(F.call.value));
    if (exact) setAutoLocator(exact.locator);
    if (!S.suggestions.length) return hideSuggest();
    S.suggestions.slice(0, 10).forEach((s, i) => {
      const meta = [];
      if (s.km) meta.push(`${s.km} km · ${s.bearing}°`);
      if (s.qso_count) meta.push(`${s.qso_count}× ${t("gearbeitet")}`);
      if (s.last_seen) meta.push(`${t("zuletzt")} ${fmtDate(s.last_seen)}`);
      const d = el("div", { class: s.worked_here ? "worked" : "", onmousedown: (e) => { e.preventDefault(); applySuggest(s); } },
        el("span", { class: "s-call" }, s.call), el("span", { class: "s-loc" }, s.locator || "?"),
        s.name ? el("span", {}, s.name) : null,
        s.worked_here ? el("span", { class: "tag" }, "DUPE") : null,
        el("span", { class: "s-meta" }, meta.join(" · ")));
      d.dataset.i = i; box.append(d);
    });
    box.classList.remove("hidden");
  }
  function hideSuggest() { $("#suggest").classList.add("hidden"); S.suggestSel = -1; }
  function moveSuggest(d) {
    const items = $$("#suggest div"); if (!items.length) return;
    S.suggestSel = (S.suggestSel + d + items.length) % items.length;
    items.forEach((it, i) => it.classList.toggle("sel", i === S.suggestSel));
  }
  function applySuggest(s) {
    if (!s) return;
    F.call.value = s.call; if (s.locator) F.loc.value = s.locator;
    if (hasDok() && s.dok && !F.dok.value) { F.dok.value = s.dok; F.dok.classList.add("auto"); }
    hideSuggest(); updateHints(); firstRcvd().focus();
  }

  let hintTimer;
  function updateHints() {
    if (S.quick) setTimeout(renderQuick, 0);
    const st = station(); const call = F.call.value.trim(); const loc = F.loc.value.trim();
    const dupeBox = $("#hint-dupe");
    if (call.length < 3) $("#hint-altloc").classList.add("hidden");
    const core = call.split("/").sort((a, b) => b.length - a.length)[0] || "";
    const prev = S.qsos.filter((q) => q.core_call === core && q.id !== S.editingId);
    const df = call.length >= 3 && prev.length ? core : null;
    if (df !== (S.dupeFilter || null)) { S.dupeFilter = df; renderQsos(); }
    if (call.length >= 3 && prev.length) {
      // Angaben der früheren QSOs direkt im Hinweis (neuestes zuerst, max. 3)
      const info = (q) => [`${fmtDate(q.ts_utc).slice(0, 6)} ${fmtTime(q.ts_utc)} UTC`, q.call, hasSerial() ? `${t("Nr")} ${pad3(q.serial_sent)}/${q.serial_rcvd || "–"}` : null,
        q.exch_rcvd ? `DOK ${q.exch_rcvd}` : null, q.locator || null, q.km ? `${q.km} km` : null, q.logged_by ? `Op ${q.logged_by}` : null].filter(Boolean).join(" · ");
      const shown = [...prev].sort((x, y) => (x.ts_utc < y.ts_utc ? 1 : -1)).slice(0, 3);
      dupeBox.textContent = t("⚠ {call} bereits gearbeitet: {info} – DUPE!", { call, info: shown.map(info).join("  |  ") + (prev.length > 3 ? ` (+${prev.length - 3})` : "") });
      dupeBox.classList.remove("hidden");
    } else dupeBox.classList.add("hidden");
    clearTimeout(hintTimer);
    if (st && /^[A-R]{2}\d{2}([A-X]{2})?$/.test(loc)) {
      hintTimer = setTimeout(async () => {
        try {
          const r = await GET(`/api/calc?my=${st.locator}&loc=${loc}&call=${encodeURIComponent(call)}`);
          $("#hint-geo").textContent = r.valid ? `${r.km} km · ${r.bearing}°` : "— km · —°";
          const pb = $("#hint-plaus");
          if (r.warnings && r.warnings.length) { pb.textContent = "⚠ " + r.warnings.join(" · "); pb.classList.remove("hidden"); } else pb.classList.add("hidden");
          updateLogMap();
        } catch (_) { /* */ }
      }, 80);
    } else { $("#hint-geo").textContent = "— km · —°"; $("#hint-plaus").classList.add("hidden"); updateLogMap(); }
  }

  $("#qso-form")?.addEventListener("submit", (e) => { e.preventDefault(); submitQso(); });

  // ------------------------------------------------------------ Operator-Fenster (zweiter Monitor)
  $("#btn-operator")?.addEventListener("click", () => { if (!S.stationId) return toast(t("Keine Station gewählt"), "err"); window.open(`/operator?station=${S.stationId}`, "cloperator", "width=1000,height=760,resizable=yes"); });
  function sendOpnote(text) { if (S.ws?.readyState === 1 && S.stationId) S.ws.send(JSON.stringify({ type: "opnote", station_id: S.stationId, text })); }
  $("#btn-opnote")?.addEventListener("click", () => { sendOpnote($("#opnote").value.trim()); toast(t("Hinweis an das Operator-Fenster gesendet"), "ok"); });
  $("#opnote")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#btn-opnote").click(); } });
  $("#btn-opnote-clear")?.addEventListener("click", () => { $("#opnote").value = ""; sendOpnote(""); });
  async function loadOpnote() { try { $("#opnote").value = S.stationId ? (await GET(`/api/stations/${S.stationId}/opnote`)).text : ""; } catch (_) { /* */ } }
  // Live-Eingabe an das Operator-Fenster (gedrosselt, nur bei Änderung)
  let typingTimer, typingLast = "";
  function sendTyping() {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      if (!S.stationId || S.ws?.readyState !== 1) return;
      const data = { call: F.call.value.trim(), rs: F.rs.value.trim(), rr: F.rr.value.trim(), nr: F.nr.value.trim(), dok: F.dok.value.trim(), loc: F.loc.value.trim(), serial: F.ns.value, cmt: F.cmt.value.trim(),
        geo: $("#hint-geo").textContent, dupe: $("#hint-dupe").classList.contains("hidden") ? "" : $("#hint-dupe").textContent, editing: !!S.editingId };
      const key = JSON.stringify(data); if (key === typingLast) return; typingLast = key;
      S.ws.send(JSON.stringify({ type: "typing", station_id: S.stationId, data }));
    }, 150);
  }
  order.forEach((inp) => inp.addEventListener("input", sendTyping));
  const _mo = new MutationObserver(sendTyping); _mo.observe($("#hint-geo"), { childList: true, characterData: true, subtree: true }); _mo.observe($("#hint-dupe"), { attributes: true, childList: true, subtree: true });
  async function submitQso() {
    if (!canLog()) return toast(t("Station ist nicht freigeschaltet"), "err");
    const body = { call: F.call.value.trim(), locator: F.loc.value.trim(), rst_sent: F.rs.value.trim() || "59", rst_rcvd: F.rr.value.trim() || "59", serial_rcvd: F.nr.value.trim(), exch_rcvd: F.dok.value.trim(), comment: F.cmt.value.trim() };
    if (!S.editingId && S.rig[S.stationId]?.freq) body.freq = S.rig[S.stationId].freq;
    if (body.call.length < 3) return F.call.focus();
    try {
      if (S.editingId) {
        await api("PATCH", `/api/qsos/${S.editingId}`, body);
        toast(t("QSO geändert"), "ok");
      } else {
        const q = await api("POST", `/api/stations/${S.stationId}/qsos`, body);
        toast(q.dupe ? t("DUPE geloggt: {call} (0 Punkte)", q) : t("{call} {locator} · {km} km · {points} Punkte", q), q.dupe ? "err" : "ok");
        Sound.play(q.dupe ? "dupe" : "qso");
      }
      clearForm();
    } catch (err) { toast(err.message, "err"); Sound.play("error"); }
  }

  // Feld eines Prüfbefunds -> Eingabefeld im Bearbeiten-Dialog
  const CHECK_FIELD_INPUT = { "Locator": "#e-loc", "Locator (fein)": "#e-loc", "Land": "#e-loc", "Entfernung": "#e-loc", "Rufzeichen": "#e-call", "RST geg.": "#e-rs",
    "RST erh.": "#e-rr", "Nr erh.": "#e-nr", "Nr geg.": "#e-ns", "Zeit": "#e-ts", "DOK": "#e-dok" };
  const FIX_INPUT = { locator: "#e-loc", call: "#e-call", rst_sent: "#e-rs", rst_rcvd: "#e-rr", serial_rcvd: "#e-nr", serial_sent: "#e-ns", exch_rcvd: "#e-dok" };
  // opts (aus der Log-Prüfung): fix = Korrekturvorschlag {feld: wert} – wird gleich eingetragen und markiert;
  // field = betroffenes Feld (wird hervorgehoben); onSaved = danach z. B. die Prüfung neu öffnen
  function editQso(q, opts = {}) {
    const box = modal(el("div", {},
      el("h3", {}, t("QSO #{nr} bearbeiten – {call}", { nr: q.serial_sent, call: q.call })),
      el("p", { id: "e-fixnote", class: "hint hidden" }),
      el("form", { id: "edit-form", class: "stack" },
        el("div", { class: "grid2" },
          lab(t("Datum/Zeit UTC"), el("input", { id: "e-ts", value: q.ts_utc.slice(0, 16).replace("T", " ") })),
          lab(t("Rufzeichen"), el("input", { id: "e-call", value: q.call })),
          lab(t("Locator"), el("input", { id: "e-loc", value: q.locator })),
          lab(t("Nr gegeben"), el("input", { id: "e-ns", value: q.serial_sent, type: "number", min: 1 })),
          lab(t("RST gegeben"), el("input", { id: "e-rs", value: q.rst_sent })),
          lab(t("RST erhalten"), el("input", { id: "e-rr", value: q.rst_rcvd })),
          lab(t("Nr erhalten"), el("input", { id: "e-nr", value: q.serial_rcvd })),
          lab(t("DOK erhalten"), el("input", { id: "e-dok", value: q.exch_rcvd || "", maxlength: 8 })),
          lab(t("Modus"), el("input", { id: "e-mode", value: q.mode })),
          lab(t("Kommentar"), el("input", { id: "e-cmt", value: q.comment }))),
        el("div", { class: "row" }, el("button", { class: "primary", id: "e-save" }, t("Änderungen speichern")), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Abbrechen")),
          el("span", { class: "grow" }), el("button", { type: "button", class: "ghost danger", onclick: () => { closeModal(); deleteQso(q); } }, t("Löschen"))))));
    // Geänderte Felder hervorheben (gelb, alter Wert im Tooltip)
    const inputs = [...box.querySelectorAll("#edit-form input")];
    const orig = new Map(inputs.map((i) => [i, i.value]));
    const mark = () => {
      let n = 0;
      for (const i of inputs) {
        const ch = i.value.trim() !== String(orig.get(i)).trim(); i.classList.toggle("changed", ch); if (ch) n++;
        i.title = ch ? t("vorher: {v}", { v: orig.get(i) || "–" }) : "";
      }
      box.querySelector("#e-save").classList.toggle("pulse", n > 0);
    };
    inputs.forEach((i) => i.addEventListener("input", mark));
    const fixes = Object.entries(opts.fix || {}).filter(([k]) => FIX_INPUT[k]);
    if (fixes.length) {
      const parts = fixes.map(([k, v]) => { const inp = box.querySelector(FIX_INPUT[k]); const before = inp.value; inp.value = v; return `${inp.closest("label").firstChild.textContent}: ${before || "–"} → ${v}`; });
      const note = box.querySelector("#e-fixnote");
      note.textContent = t("Vorschlag aus der Log-Prüfung eingetragen ({c}). Prüfen und mit „Änderungen speichern“ übernehmen.", { c: parts.join(", ") });
      note.classList.remove("hidden");
    }
    mark();
    const focusEl = (fixes.length && box.querySelector(FIX_INPUT[fixes[0][0]])) || (opts.field && box.querySelector(CHECK_FIELD_INPUT[opts.field] || ""));
    if (focusEl) { if (!fixes.length) focusEl.classList.add("attention"); setTimeout(() => { focusEl.focus(); focusEl.select?.(); }, 50); }
    box.querySelector("#edit-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const g = (id) => box.querySelector(id).value.trim();
      const ts = g("#e-ts").replace(" ", "T");
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(ts)) return toast(t("Zeitformat: JJJJ-MM-TT HH:MM"), "err");
      try {
        await api("PATCH", `/api/qsos/${q.id}`, { ts_utc: ts.slice(0, 16) + ":00Z", call: g("#e-call"), locator: g("#e-loc"), serial_sent: Number(g("#e-ns")), rst_sent: g("#e-rs"), rst_rcvd: g("#e-rr"), serial_rcvd: g("#e-nr"), exch_rcvd: g("#e-dok"), mode: g("#e-mode"), comment: g("#e-cmt") }, { stationId: q.station_id });
        closeModal(); toast(t("QSO gespeichert"), "ok");
        if (opts.onSaved) opts.onSaved();
      } catch (err) { toast(err.message, "err"); }
    });
  }
  const lab = (text, input) => el("label", {}, text, input);
  async function deleteQso(q) {
    if (!confirm(t("QSO #{nr} mit {call} wirklich löschen?", { nr: q.serial_sent, call: q.call }))) return;
    try { await api("DELETE", `/api/qsos/${q.id}`, null, { stationId: q.station_id }); toast(t("QSO gelöscht")); } catch (err) { toast(err.message, "err"); }
  }
  $("#btn-serial")?.addEventListener("click", async () => {
    const st = station(); if (!st || !canLog()) return toast(t("Station nicht freigeschaltet"), "err");
    const v = prompt(t("Nächste zu vergebende Seriennummer für {call}:", { call: st.call }), st.serial_next);
    if (v === null || !/^\d+$/.test(v)) return;
    try { await api("POST", `/api/stations/${st.id}/serial`, { start: Number(v) }); toast(t("Nächste Nr.: {nr}", { nr: pad3(v) }), "ok"); } catch (err) { toast(err.message, "err"); }
  });

  // ------------------------------------------------------------ Hilfe (F1 / „?“ im Kopf)
  function helpDialog() {
    const K = (keys, what) => el("tr", {}, el("td", { class: "keys" }, ...keys.map((k) => el("kbd", {}, k))), el("td", {}, what));
    const H = (title, ...rows) => [el("h4", {}, title), el("table", { class: "help-table" }, el("tbody", {}, ...rows))];
    const P = (text) => el("p", { class: "muted small" }, text);
    const box = modal(el("div", { class: "help" }, el("h3", {}, t("Hilfe und Tastenkürzel")),
      ...H(t("Loggen (Eingabeformular)"),
        K(["Enter"], t("Weiter zum nächsten nötigen Feld (wie Tab: Rufzeichen → Nr erh. → Locator → Kommentar; RST nur per Klick). Stehen Rufzeichen und Locator, wird im Feld Nr erh., Locator oder Kommentar das QSO geloggt.")),
        K(["Leertaste"], t("Springt wie Tab und Enter nur über die nötigen Felder: Rufzeichen → Nr erh. → Locator → Kommentar → Rufzeichen (im Rufzeichenfeld wird dabei die Stationsdatenbank abgefragt). Im Kommentar bleibt die Leertaste ein Leerzeichen.")),
        K(["⚙", t("Schnelleingabe")], t("Alles in eine Zeile, Reihenfolge egal, z. B. „DL1ABC JO31AA 012 57 G01“ – BeamLog erkennt Rufzeichen, Locator, Nr erh., RST erh. (51–59, CW 511–599) und DOK; Enter übernimmt auch Teile (z. B. erst Rufzeichen, dann Nummer) und loggt, sobald alles da ist; Enter auf leerer Zeile loggt ohne Nr erh. Eindeutig machen: r44 = RST, #12 = Nummer. Ein/aus und Position (über/unter den Feldern) unter ⚙ Einstellungen (je Browser).")),
        K(["DOK"], t("Ist der Austausch des Contests „DOK/OV“ (Verwaltung → Contest), erscheint statt der Nummer das Feld „DOK erh.“; bei „Nummer + DOK“ beides. Der DOK wird aus der Stationsdatenbank vorbelegt.")),
        K(["↑", "↓"], t("In der Vorschlagsliste unter dem Rufzeichen blättern.")),
        K(["Enter", "Tab"], t("Markierten Vorschlag übernehmen (Rufzeichen und Locator).")),
        K(["Esc"], t("Formular leeren (bzw. offenes Fenster schließen).")),
        K(["F1"], t("Diese Hilfe.")),
        K(["Klick auf Standort"], t("Hat ein Rufzeichen mehrere bekannte Locator, erscheinen sie unter dem Formular zur Auswahl.")),
        K(["✈ Flugzeuge"], t("Knopf an der Karte: Flugzeuge (ADS-B) einblenden – wie AirScout. Grüner Balken = Zone gemeinsamer Sichtbarkeit auf dem Pfad, orange Flugzeuge = im Korridor und von beiden Stationen sichtbar, darunter die Liste mit Entfernung vom Pfad und Kreuzungszeit. Quelle in der Verwaltung (adsb.fi oder eigener Empfänger)."))),
      ...H(t("Chat, KST und DM"),
        K(["Enter"], t("Nachricht senden (Chat, KST-Tab, DM-Gespräch).")),
        K(["Klick auf Rufzeichen"], t("Im KST-Tab, im DM-Gespräch oder in der Nutzerliste: Rufzeichen und Locator in den Logger übernehmen.")),
        K(["DM"], t("Knopf an einer KST-Nachricht: Gespräch mit dem Absender öffnen. Die Eingabe geht dann nur an diesen Kontakt.")),
        K(["↓ Neueste"], t("Erscheint, wenn du hochgescrollt hast: springt ans Ende. Solange du oben bist, zieht nichts nach unten.")),
        K(["↗"], t("Chat als eigenes Fenster ausklinken (z. B. für den zweiten Bildschirm). Töne kommen nur aus dem Hauptfenster.")),
        K(["Rundruf"], t("Noch nicht gearbeitete KST-Nutzer im Umkreis gezielt anschreiben: Liste laden, „Nächste →“ dreht die Auswahl weiter, bereits Angeschriebene werden übersprungen. Eigene Texte lassen sich speichern.")),
        K(["🖥 Operator"], t("Operator-Fenster für den zweiten Monitor: zeigt live Rufzeichen, Nummern, RST, Locator, Entfernung/Richtung, eine Dupe-Warnung, den Hinweis des Loggers (Feld über der Karte, z. B. Frequenz) und die letzten QSOs. Läuft auch auf einem anderen PC im Netz über /operator?station=ID."))),
      ...H(t("Allgemein"),
        K(["Loggen", "Log", "Statistik", "Verwaltung"], t("Reiter oben: Eingabe, komplettes Log mit Suche und Log-Prüfung, Auswertung, Verwaltung (Admin).")),
        K(["Contest / Station"], t("Auswahl in der Leiste unter dem Kopf. Jede Station hat eigenes Rufzeichen, Band, Seriennummer und eigenen KST-Chat.")),
        K(["🔔"], t("Töne an/aus: Pling beim QSO, Brummen bei Dupe, Ping bei Chat/DM/„an mich“, Tick wenn eine andere Station loggt.")),
        K(["📱"], t("Adresse des Servers als QR-Code für Handy oder Tablet.")),
        K(["◐"], t("Hell/Dunkel umschalten.")),
        K(["⚙"], t("Einstellungen dieses Browsers: Nutzername (Chat, Log, Aktionsprotokoll), Sprache der Oberfläche (eigene Übersetzungen über die Verwaltung) und Schnelleingabe ein/aus. Auch per Klick auf den Namen im Kopf."))),
      P(t("Export und Abgabe: in der Verwaltung unter „Export / Abgabe“ – EDI je Station/Band (mit Log-Prüfung), ADIF, CSV oder alle Bänder als EDI-ZIP. Jede Änderung steht im Aktionsprotokoll.")),
      el("div", { class: "row" }, el("span", { class: "muted small grow" }, `${S.info.app || "BeamLog"} ${S.info.version || ""} · ${S.info.copyright || ""} · ${S.info.license || ""}`, " · ", el("a", { href: S.info.source_url, target: "_blank", rel: "noopener" }, t("Quellcode"))), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Schließen")))));
    box.classList.add("wide");
  }
  $("#help-btn")?.addEventListener("click", helpDialog);
  document.addEventListener("keydown", (e) => { if (e.key === "F1" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); if ($("#modal").classList.contains("hidden")) helpDialog(); } });

  // ------------------------------------------------------------ Karte (Leaflet, lokal gebündelt; Kacheln von OSM oder eigenem Server)
  function locToLatLon(loc) {
    loc = (loc || "").toUpperCase();
    if (!/^[A-R]{2}[0-9]{2}([A-X]{2})?$/.test(loc)) return null;
    let lon = (loc.charCodeAt(0) - 65) * 20 - 180 + Number(loc[2]) * 2;
    let lat = (loc.charCodeAt(1) - 65) * 10 - 90 + Number(loc[3]);
    if (loc.length >= 6) { lon += (loc.charCodeAt(4) - 65) * (2 / 24) + 1 / 24; lat += (loc.charCodeAt(5) - 65) * (1 / 24) + 1 / 48; }
    else { lon += 1; lat += 0.5; }
    return [lat, lon];
  }
  function geodesic(a, b, n = 48) {
    const r = Math.PI / 180, [lat1, lon1] = [a[0] * r, a[1] * r], [lat2, lon2] = [b[0] * r, b[1] * r];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2));
    if (d < 1e-9) return [a, b];
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
      const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
      const z = A * Math.sin(lat1) + B * Math.sin(lat2);
      pts.push([Math.atan2(z, Math.sqrt(x * x + y * y)) / r, Math.atan2(y, x) / r]);
    }
    return pts;
  }
  const Maps = {};
  function makeMap(id) {
    if (Maps[id]) return Maps[id];
    if (typeof L === "undefined") return null;
    const map = L.map(id, { zoomControl: true, attributionControl: true }).setView([51, 10], 5);
    const url = S.info.tile_cache ? `${location.origin}/tiles/{z}/{x}/{y}.png` : (localStorage.getItem("cl.tileurl") || S.info.tile_url || "https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    L.tileLayer(url, { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
    const m = { map, layer: L.layerGroup().addTo(map), dots: L.layerGroup().addTo(map) };
    Maps[id] = m;
    return m;
  }
  function drawQsoDots(m, qsos) {
    m.dots.clearLayers();
    for (const q of qsos) {
      const p = locToLatLon(q.locator); if (!p || q.dupe) continue;
      L.circleMarker(p, { radius: 3, color: "#3ddc84", fillOpacity: .8, weight: 1 }).bindTooltip(`${q.call} ${q.locator} · ${q.km} km`).addTo(m.dots);
    }
  }
  function drawBearing(m, myLoc, loc, label) {
    m.layer.clearLayers();
    const a = locToLatLon(myLoc); if (!a) return;
    L.circleMarker(a, { radius: 6, color: "#3fb3ff", fillColor: "#3fb3ff", fillOpacity: 1 }).bindTooltip(`${t("Eigene Station")} ${myLoc}`).addTo(m.layer);
    const b = locToLatLon(loc);
    if (!b) { m.map.setView(a, 7); return; }
    // Feld des Partners als Rechteck
    const sz = loc.length >= 6 ? [1 / 24, 2 / 24] : [1, 2];
    L.rectangle([[b[0] - sz[0] / 2, b[1] - sz[1] / 2], [b[0] + sz[0] / 2, b[1] + sz[1] / 2]], { color: "#ff5c6c", weight: 1, fillOpacity: .25 }).addTo(m.layer);
    const pts = geodesic(a, b);
    L.polyline(pts, { color: "#ff5c6c", weight: 3, opacity: .9 }).addTo(m.layer);
    // Pfeilspitze in Linienrichtung
    const p1 = pts[pts.length - 2], p2 = pts[pts.length - 1];
    const ang = Math.atan2((p2[1] - p1[1]) * Math.cos(p2[0] * Math.PI / 180), p2[0] - p1[0]) * 180 / Math.PI;
    // Pfeilspitze: Spitze liegt genau auf dem Partnerpunkt, Körper zeigt entlang der Linie zurück
    L.marker(b, { icon: L.divIcon({ className: "arrow-icon", html: `<svg viewBox="0 0 32 32" width="32" height="32" style="transform:rotate(${ang}deg)"><path d="M16 16 L25 31 L16 25 L7 31 Z" fill="#ff5c6c" stroke="#000" stroke-width="1"/></svg>`, iconSize: [32, 32], iconAnchor: [16, 16] }), interactive: false }).addTo(m.layer);
    if (label) L.marker(b, { icon: L.divIcon({ className: "map-label", html: label, iconAnchor: [-18, 11] }), interactive: false }).addTo(m.layer);
    m.map.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 9 });
  }
  function updateLogMap() {
    const st = station(); const m = makeMap("map-log"); if (!m) return;
    setTimeout(() => m.map.invalidateSize(), 50);
    if (!st) { m.layer.clearLayers(); m.dots.clearLayers(); return; }
    const loc = F.loc.value.trim().toUpperCase();
    const geo = $("#hint-geo").textContent;
    drawBearing(m, st.locator, loc, locToLatLon(loc) ? `${F.call.value.trim() || loc} · ${geo}` : "");
    $("#map-info").textContent = locToLatLon(loc) ? `${loc}: ${geo}` : `${st.locator} · ${S.qsos.filter((q) => !q.dupe).length} QSOs`;
    if (Planes.on) Planes.refresh(true);
  }
  // ------------------------------------------------------------ Flugzeug-Scatter (ADS-B, wie AirScout) – zuschaltbare Ebene
  // ---- Flugzeug-Darstellung (wie AirScout): Status, Hover-Text, Seitenansicht des Pfads
  const PLANE_COL = { hot: "#ffb347", soon: "#ffe066", visible: "#9fd3ff", far: "#6b7785", low: "#8b5a5a" };
  // erst bei Verwendung übersetzen (beim Laden des Skripts ist die Sprache noch nicht geladen)
  const SIZE_LABEL = { heavy: "schwer", large: "groß", medium: "mittel", light: "leicht" };
  const STATUS_LABEL = { hot: "im Korridor, beidseitig sichtbar", soon: "kreuzt bald den Pfad", visible: "beidseitig sichtbar, neben dem Pfad", far: "außer Reichweite", low: "zu tief für beide Stationen" };
  function pointAlong(a, b, f) {  // Großkreis-Zwischenpunkt (wie adsb.point_along)
    if (!a || !b) return null; const R = Math.PI / 180;
    const [la1, lo1, la2, lo2] = [a[0] * R, a[1] * R, b[0] * R, b[1] * R];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
    if (d < 1e-9) return a;
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2), y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2), z = A * Math.sin(la1) + B * Math.sin(la2);
    return [Math.atan2(z, Math.sqrt(x * x + y * y)) / R, Math.atan2(y, x) / R];
  }
  const km1 = (m) => (m / 1000).toLocaleString("de", { maximumFractionDigits: 1 });
  function planeTitle(p) {
    const name = `${p.flight || p.hex}${p.type ? " · " + p.type : ""}${p.size ? " (" + t(SIZE_LABEL[p.size]) + ")" : ""}`;
    const lines = [`<b>${esc(name)}</b> – ${STATUS_LABEL[p.status] ? t(STATUS_LABEL[p.status]) : ""}`,
      `${t("Höhe")} FL${p.fl} = ${km1(p.alt_m)} km · ${p.gs_kmh} km/h · ${t("Kurs")} ${Math.round(p.track)}°${p.vr_ms ? ` · ${p.vr_ms > 0 ? "↗" : "↘"} ${Math.abs(p.vr_ms)} m/s` : ""}`,
      `${t("Mindesthöhe hier")} ${km1(p.req_m)} km → <b style="color:${p.margin_m > 0 ? "#3ddc84" : "#ff6b6b"}">${p.margin_m > 0 ? "+" : ""}${km1(p.margin_m)} km</b> ${t("Höhenreserve")}`,
      `${Math.abs(p.xt_km)} km ${t("vom Pfad")} · km ${p.at_km} ${t("des Pfads")} · ${t("Elevation")} ${p.elev1}° / ${p.elev2}°`];
    if (p.cross) lines.push(p.cross.on_path
      ? `<b>${t("kreuzt in")} ${p.eta_min != null ? Math.round(p.eta_min) : "> 60"} min</b> ${t("um")} ${p.cross.utc} UTC ${t("bei km")} ${p.cross.km}${p.cross.in_zone ? " ✓ " + t("in der Zone") : ""}${p.cross.margin_m != null ? ` · ${t("dort")} ${p.cross.margin_m > 0 ? "+" : ""}${km1(p.cross.margin_m)} km` : ""}`
      : `${t("kreuzt die Verlängerung des Pfads")} (km ${p.cross.km}) ${t("in")} ${p.eta_min != null ? Math.round(p.eta_min) : "> 60"} min`);
    return lines.join("<br>");
  }
  // Flugzeug-Symbol als SVG (zeigt nach Norden) und um den Kurs gedreht – unabhängig von Schriftart/Emoji-Darstellung des ✈
  const planeIcon = (track, col, size) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="display:block;margin:auto;transform:rotate(${Math.round(track || 0)}deg)"><path d="M12 1.6c-.9 0-1.5.8-1.5 1.8V9L2.2 13.9v2.1l8.3-2.6v5.2l-2.2 1.6V22l3.7-1.1 3.7 1.1v-1.8l-2.2-1.6v-5.2l8.3 2.6v-2.1L13.5 9V3.4c0-1-.6-1.8-1.5-1.8z" fill="${col}" stroke="#0b0f14" stroke-width=".9" stroke-linejoin="round"/></svg>`;
  function planeChip(p, onclick) {
    const txt = p.status === "soon" && p.cross ? `${p.flight || p.hex} ${p.type} FL${p.fl} · ${t("kreuzt in")} ${Math.round(p.eta_min)} min ${t("bei km")} ${p.cross.km} (${p.cross.utc.slice(0, 5)}) · +${km1(p.cross.margin_m || 0)} km`
      : `${p.flight || p.hex} ${p.type} FL${p.fl} · ${Math.abs(p.xt_km)} km ${t("vom Pfad")} · km ${p.at_km} · ${p.margin_m > 0 ? "+" : ""}${km1(p.margin_m)} km`;
    const s = el("span", { class: `pl ${p.status}`, onclick, title: planeTitle(p).replace(/<[^>]+>/g, "") + "\n" + t("Klicken: Karte dorthin") }, (p.size === "heavy" ? "✈✈ " : "✈ ") + txt); return s;
  }
  function planeProfile(r) {
    // Seitenansicht: x = km entlang des Pfads, y = Höhe; Kurve = Mindesthöhe (Funkhorizont beider Stationen), Punkte = Flugzeuge
    if (!r.profile || !r.profile.length || !r.dist_km) return null;
    // in tatsächlicher Breite zeichnen (früher feste 520 px + preserveAspectRatio="none" -> Schrift und Punkte waren verzerrt)
    const W = Math.max(320, Math.round($("#plane-list")?.clientWidth || 520)), H = 110, L = 34, Bt = 16, maxAlt = 13000;
    const x = (km) => L + (W - L - 6) * km / r.dist_km, y = (m) => H - Bt - (H - Bt - 6) * Math.min(m, maxAlt) / maxAlt;
    const pts = r.profile.map((q) => `${x(q.km).toFixed(1)},${y(q.req_m).toFixed(1)}`).join(" ");
    let svg = `<svg class="plane-profile" viewBox="0 0 ${W} ${H}" role="img" aria-label="${t("Pfadprofil")}">`;
    svg += `<polygon points="${x(0)},${y(0)} ${pts} ${x(r.dist_km)},${y(0)}" fill="rgba(255,107,107,.18)"/><polyline points="${pts}" fill="none" stroke="#ff6b6b" stroke-width="1.2"/>`;
    for (const fl of [100, 200, 300, 400]) { const m = fl * 30.48; svg += `<line x1="${L}" y1="${y(m)}" x2="${W - 6}" y2="${y(m)}" stroke="currentColor" stroke-opacity=".12"/><text x="2" y="${y(m) + 4}" font-size="9" fill="currentColor" opacity=".6">FL${fl}</text>`; }
    if (r.zone) svg += `<rect x="${x(r.zone.from_km)}" y="${H - Bt + 2}" width="${Math.max(2, x(r.zone.to_km) - x(r.zone.from_km))}" height="4" fill="#3ddc84" opacity=".7"/>`;
    for (const p of r.planes) { if (p.at_km < 0 || p.at_km > r.dist_km) continue; svg += `<circle cx="${x(p.at_km)}" cy="${y(p.alt_m)}" r="${p.size === "heavy" ? 5 : 3.5}" fill="${PLANE_COL[p.status]}" stroke="#000" stroke-width=".5"><title>${esc(planeTitle(p).replace(/<[^>]+>/g, ""))}</title></circle>`; }
    svg += `<text x="${L}" y="${H - 3}" font-size="9" fill="currentColor" opacity=".6">${esc(r.my)}</text><text x="${W - 6}" y="${H - 3}" font-size="9" text-anchor="end" fill="currentColor" opacity=".6">${esc(r.other)} · ${r.dist_km} km</text></svg>`;
    const box = el("div", { class: "plane-profile-box" }); box.innerHTML = svg;
    // Legende: was Linie, Balken und Punkte bedeuten
    const dot = (st, label) => el("span", {}, el("i", { class: "dot", style: `background:${PLANE_COL[st]}` }), t(label));
    box.append(el("div", { class: "plane-legend", title: t("Jeder Punkt ist ein Flugzeug: links/rechts = wo es entlang des Pfads steht (km ab der eigenen Station), Höhe = Flughöhe. Es wandert mit, während es fliegt (Aktualisierung alle 5 s).") },
      el("span", {}, el("i", { class: "line" }), t("Mindesthöhe (darüber sehen beide Stationen das Flugzeug)")),
      el("span", {}, el("i", { class: "bar" }), t("Zone gemeinsamer Sichtbarkeit")),
      dot("hot", "im Korridor"), dot("soon", "kreuzt bald"), dot("visible", "sichtbar, neben dem Pfad"), dot("low", "zu tief"), dot("far", "außer Reichweite")));
    return box;
  }
  const Planes = {
    on: localStorage.getItem("cl.planes") === "1", timer: null, last: "", busy: false, profile: localStorage.getItem("cl.planes.profile") !== "0",
    layer() { const m = makeMap("map-log"); if (!m) return null; if (!m.planes) { m.planes = L.layerGroup().addTo(m.map); m.zone = L.layerGroup().addTo(m.map); } return m; },
    toggle() { this.on = !this.on; localStorage.setItem("cl.planes", this.on ? "1" : "0"); $("#btn-planes").classList.toggle("active", this.on); $("#plane-list").classList.toggle("hidden", !this.on);
      this.size(); if (this.on) this.refresh(true); else { this.stop(); const m = this.layer(); if (m) { m.planes.clearLayers(); m.zone.clearLayers(); } } },
    size() { $(".map-card").classList.toggle("planes-on", this.on); const m = Maps["map-log"]; if (m) setTimeout(() => m.map.invalidateSize(), 250); },
    markers: {},
    goTo(p) { const m = this.layer(); if (!m) return; m.map.setView([p.lat, p.lon], Math.max(m.map.getZoom(), 8)); this.markers[p.hex]?.openTooltip(); },
    stop() { clearTimeout(this.timer); this.timer = null; },
    async refresh(now) {
      this.stop(); if (!this.on) return;
      const st = station(); const loc = F.loc.value.trim().toUpperCase();
      if (!st) { $("#plane-list").textContent = t("Keine Station gewählt"); return; }
      const key = `${st.locator}|${/^[A-R]{2}\d{2}([A-X]{2})?$/.test(loc) ? loc : ""}`;
      if (!this.busy && (now || key !== this.last)) {
        this.busy = true; this.last = key;
        try { this.draw(await GET(`/api/aircraft?my=${st.locator}&loc=${key.split("|")[1]}`)); } catch (err) { $("#plane-list").innerHTML = ""; $("#plane-list").append(el("span", { class: "warn" }, `✈ ${err.message}`)); }
        this.busy = false;
      }
      this.timer = setTimeout(() => this.refresh(true), 5000);
    },
    draw(r) {
      const m = this.layer(); if (!m) return;
      m.planes.clearLayers(); m.zone.clearLayers(); this.markers = {};
      if (r.zone) L.polyline([r.zone.from, r.zone.to], { color: "#3ddc84", weight: 9, opacity: .45 }).bindTooltip(t("Zone gemeinsamer Sichtbarkeit (Reiseflughöhe): km {a}–{b} des Pfads", { a: r.zone.from_km, b: r.zone.to_km })).addTo(m.zone);
      for (const p of r.planes) {
        const st = p.status || (p.visible_both ? "visible" : "far"); const big = st === "hot" || p.size === "heavy";
        this.markers[p.hex] = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "plane-icon", html: planeIcon(p.track, PLANE_COL[st], big ? 24 : 18), iconSize: [26, 26], iconAnchor: [13, 13] }), interactive: true })
          .bindTooltip(planeTitle(p), { className: "plane-tip", direction: "top", offset: [0, -10] }).addTo(m.planes);
        if (p.cross && p.cross.on_path && (st === "soon" || st === "hot")) {  // vorhergesagter Kreuzungspunkt
          const frac = Math.max(0, Math.min(1, p.cross.km / r.dist_km)); const pt = pointAlong(r.path_from, r.path_to, frac);
          if (pt) L.circleMarker(pt, { radius: 4, color: PLANE_COL[st], fillColor: PLANE_COL[st], fillOpacity: .9, weight: 1 }).bindTooltip(`${p.flight || p.hex}: ${t("kreuzt")} ${p.cross.utc} UTC · km ${p.cross.km}`).addTo(m.planes);
        }
      }
      const box = $("#plane-list"); box.innerHTML = "";
      const hot = r.planes.filter((p) => p.status === "hot"), soon = r.planes.filter((p) => p.status === "soon");
      box.append(el("span", { class: "muted small" }, r.other ? `✈ ${r.planes.length} ${t("Flugzeuge")} · ${t("Korridor")} ±${r.corridor_km} km · ${r.zone ? t("Zone km {a}–{b}", { a: r.zone.from_km, b: r.zone.to_km }) : t("keine gemeinsame Sichtbarkeit (Pfad zu lang)")}` : `✈ ${r.planes.length} ${t("Flugzeuge im Umkreis")} – ${t("Locator eingeben für Pfad-Auswertung")}`),
        r.other ? el("button", { type: "button", class: "ghost small", title: t("Seitenansicht des Pfads (Mindesthöhe, Flugzeuge) ein-/ausblenden"), onclick: () => { this.profile = !this.profile; localStorage.setItem("cl.planes.profile", this.profile ? "1" : "0"); this.draw(r); } }, t("Profil")) : null);
      for (const p of hot.slice(0, 5)) box.append(planeChip(p, () => this.goTo(p)));
      for (const p of soon.slice(0, 4)) box.append(planeChip(p, () => this.goTo(p)));
      box.append(el("span", { class: "muted small attrib" }, r.attribution));
      if (this.profile && r.other) { const pr = planeProfile(r); if (pr) box.append(pr); }
    },
  };
  $("#btn-planes")?.addEventListener("click", () => Planes.toggle());
  if (Planes.on) { $("#btn-planes").classList.add("active"); $("#plane-list").classList.remove("hidden"); Planes.size(); setTimeout(() => Planes.refresh(true), 1500); }
  $("#adsb-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("POST", "/api/settings", { adsb_source: $("#adsb-source").value, adsb_local_url: $("#adsb-local").value.trim(), adsb_corridor_km: $("#adsb-corridor").value, adsb_antenna_m: $("#adsb-antenna").value }); toast(t("Einstellungen gespeichert"), "ok"); } catch (err) { toast(err.message, "err"); }
  });
  $("#lookup-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { lookup_provider: $("#lookup-provider").value };
    $$(".lookup-svc").forEach((r) => {
      const p = r.dataset.svc; body[`lookup_user_${p}`] = r.querySelector(".lk-user").value.trim();
      if (r.querySelector(".lk-pass").value) body[`lookup_pass_${p}`] = r.querySelector(".lk-pass").value;
    });
    try { await api("POST", "/api/settings", body); $$(".lookup-svc .lk-pass").forEach((x) => { x.value = ""; }); toast(t("Einstellungen gespeichert"), "ok"); fillPoll(); } catch (err) { toast(err.message, "err"); }
  });
  $$(".lookup-svc .lk-test").forEach((b) => b.addEventListener("click", async () => {
    const out = $("#lookup-result"); out.textContent = "…";
    try { const r = await api("POST", "/api/lookup/test", { provider: b.closest(".lookup-svc").dataset.svc }); out.textContent = r.msg; out.style.color = r.ok ? "var(--ok)" : "var(--bad)"; } catch (err) { out.textContent = err.message; }
  }));
  async function tilesStatus() {
    try {
      const s = await GET("/api/tiles/status"); const j = s.job;
      $("#tc-info").textContent = `${s.tiles} ${t("Kacheln im Cache")} (${s.size_mb} MB)` + (j.running ? ` · ${t("lädt")} ${j.done}/${j.total}${j.errors ? `, ${j.errors} ${t("Fehler")}` : ""}` : (j.total ? ` · ${t("zuletzt")}: ${j.done}/${j.total}${j.skipped ? `, ${j.skipped} ${t("schon vorhanden")}` : ""}${j.errors ? `, ${j.errors} ${t("Fehler")}` : ""}${j.message ? ` – ${j.message}` : ""}` : ""));
      $("#btn-tc-stop").classList.toggle("hidden", !j.running);
      if (j.running) setTimeout(tilesStatus, 1500);
    } catch (_) { /* */ }
  }
  $("#tile-cache")?.addEventListener("change", async () => { try { await api("POST", "/api/settings", { tile_cache: $("#tile-cache").checked ? "1" : "0" }); toast(t("Gespeichert – Seite neu laden, damit die Karten den Cache nutzen"), "ok"); } catch (err) { toast(err.message, "err"); } });
  $("#tc-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { const r = await api("POST", "/api/tiles/prefetch", { locator: $("#tc-loc").value.trim(), radius_km: Number($("#tc-radius").value), zmin: 4, zmax: Number($("#tc-zoom").value) }); toast(t("{n} Kacheln werden geladen", { n: r.total }), "ok"); tilesStatus(); } catch (err) { toast(err.message, "err"); }
  });
  $("#btn-tc-stop")?.addEventListener("click", () => api("POST", "/api/tiles/stop").then(tilesStatus).catch(() => {}));
  $("#btn-tc-clear")?.addEventListener("click", async () => { if (confirm(t("Alle gespeicherten Kacheln löschen?"))) { await api("DELETE", "/api/tiles"); tilesStatus(); } });
  $("#tile-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("POST", "/api/settings", { tile_url: $("#tile-url").value.trim() }); toast(t("Kachel-URL gespeichert – Seite neu laden"), "ok"); } catch (err) { toast(err.message, "err"); }
  });

  // ------------------------------------------------------------ Scoreboard
  async function renderScoreboard() {
    const tb = $("#scoreboard tbody"); if (!tb) { if (S.contestId) { try { (await GET(`/api/contests/${S.contestId}/scoreboard`)).forEach((r) => { if (r.rig) S.rig[r.id] = r.rig; }); } catch (_) { /* */ } } return; }
    tb.innerHTML = "";
    if (!S.contestId) return;
    let rows = [];
    try { rows = await GET(`/api/contests/${S.contestId}/scoreboard`); } catch (_) { return; }
    tb.append(el("tr", {}, el("th", {}, t("Station")), el("th", {}, t("Band")), el("th", { class: "num" }, t("QSOs")), el("th", { class: "num" }, t("Pkt")), el("th", { class: "num" }, t("Felder")), el("th", { class: "num" }, "ODX"), el("th", { class: "num" }, "/h")));
    let tq = 0, tp = 0;
    for (const r of rows) {
      if (r.rig) S.rig[r.id] = r.rig;
      tq += r.qsos - r.dupes; tp += r.score ?? r.points ?? 0;
      const tr = el("tr", { style: "cursor:pointer", onclick: () => { $("#sel-station").value = r.id; $("#sel-station").dispatchEvent(new Event("change")); } },
        el("td", {}, r.id === S.stationId ? el("b", {}, r.call) : r.call, r.rig?.freq ? el("div", { class: "muted small" }, `${r.rig.freq} MHz`) : null), el("td", {}, r.band),
        el("td", { class: "num" }, r.qsos - r.dupes), el("td", { class: "num", title: r.multiplier != null ? `${(r.points || 0).toLocaleString("de")} × ${r.multiplier}` : "" }, (r.score ?? r.points ?? 0).toLocaleString("de")), el("td", { class: "num" }, r.squares),
        el("td", { class: "num" }, r.odx_km || "–"), el("td", { class: "num" }, r.rate_last_hour));
      tb.append(tr);
    }
    if (rows.length > 1) tb.append(el("tr", { class: "total" }, el("td", {}, el("b", {}, t("Gesamt"))), el("td", {}, `${rows.length} ${t("Bänder")}`), el("td", { class: "num" }, el("b", {}, tq)), el("td", { class: "num" }, el("b", {}, tp.toLocaleString("de"))), el("td", { colspan: 3 })));
  }

  // ------------------------------------------------------------ WebSocket / Chat
  function connectWs() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws?nick=${encodeURIComponent(S.nick)}`);
    S.ws = ws;
    ws.onopen = () => { $("#conn").classList.add("on"); Sound.quietUntil = Date.now() + 3000; sendStatus(); };
    ws.onclose = () => { $("#conn").classList.remove("on"); setTimeout(connectWs, 2000); };
    ws.onmessage = async (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === "chat") { if ((m.msg.contest_id || 0) === (S.contestId || 0)) { appendChat(m.msg); if (m.msg.nick !== S.nick) { Sound.play("chat"); if (S.kst.tab !== "local" || POPUP === false && document.hidden) { S.chatUnread = (S.chatUnread || 0) + 1; renderKstBadges(); } } } }
      else if (m.type?.startsWith("kst") && m.station_id !== S.stationId) { /* KST-Ereignis einer anderen Station */ }
      else if (m.type === "kst") {
        S.kst.msgs.push(m.msg); S.kst.msgs.splice(0, S.kst.msgs.length - 800);
        const incoming = m.msg.to_me && !m.msg.own;
        if (S.kst.tab === "local") S.kst.unread++;
        if (incoming) {
          if (!(S.kst.tab === "dm" && S.kst.dm && coreOf(S.kst.dm) === coreOf(m.msg.call))) S.kst.unreadDm++;
          Sound.play("chat");
          if (Date.now() - (S.kst.lastToast || 0) > 1500) { S.kst.lastToast = Date.now(); toast(`KST ${m.msg.call}: ${m.msg.text}`.slice(0, 120)); }
        }
        // Eigene gerichtete Nachricht (auch aus einem anderen KST-Client mit demselben Login): DM-Gespräch dazu öffnen,
        // damit die Unterhaltung hier sichtbar weitergeht. Eingehende DM ohne offenes Gespräch: Kontakt vorwählen.
        // … aber nicht, wenn hier gerade ein anderes Gespräch aktiv ist (Text in der Eingabe oder Nachrichten in den
        // letzten 3 Minuten) – sonst würde jede DM eines anderen Operators derselben Station das Fenster umschalten.
        const lastTs = S.kst.dm ? (S.kst.msgs.filter((x) => coreOf(x.own ? x.to : x.call) === coreOf(S.kst.dm)).pop()?.ts || "") : "";
        const busy = !!$("#kst-input").value.trim() || (lastTs && Date.now() - Date.parse(lastTs) < 180000);
        if (m.msg.own && m.msg.to && coreOf(m.msg.to) !== coreOf(S.kst.dm) && !busy) { S.kst.dm = m.msg.to; if (S.kst.tab !== "local") setChatTab("dm"); }
        else if (incoming && !S.kst.dm) S.kst.dm = m.msg.call;
        renderKst();
        if (m.msg.own) { Scroll.toBottom($("#kst-log")); Scroll.toBottom($("#kst-dm-msgs")); }  // eigene Nachricht: immer ans Ende
      }
      else if (m.type === "kst_users") { S.kst.users = m.users; renderKstUsers(); renderKst(); }
      else if (m.type === "kst_status") { S.kst.status = { ...S.kst.status, state: m.state, error: m.error }; renderKstStatus(); }
      else if (m.type === "kst_notice") { S.kst.notices = [...(S.kst.notices || []), m.notice].slice(-30); renderKst(); }
      else if (m.type === "kst_broadcast") {
        const s_ = $("#rr-status"); if (s_) s_.textContent = m.done < m.total ? `${m.done}/${m.total} ${t("gesendet")} – ${t("zuletzt")} ${m.call} …` : `${t("fertig")}: ${m.total} ${t("gesendet")}`;
        const sent = $("#rr-sent"); if (sent) sent.append(el("span", { class: "tag me" }, `✓ ${m.call}`), " ");
        const cb = $(`#rr-list .rr-sel[value="${m.call}"]`); if (cb) { cb.checked = false; cb.closest("label").classList.add("sent"); }
      }
      else if (m.type === "rig") { S.rig[m.station_id] = { freq: m.freq, mode: m.mode, ts: m.ts }; if (m.station_id === S.stationId) renderStationBar(); renderScoreboard(); }
      else if (m.type === "presence") renderPresence(m.users);
      else if (m.type === "opnote") { if (m.station_id === S.stationId && m.by !== S.nick) $("#opnote").value = m.text; }
      else if (m.type === "update_available") { const b = $("#update-badge"); b.textContent = `⬆ v${m.version}`; b.classList.remove("hidden"); toast(t("Neue Version {v} verfügbar – Verwaltung → Updates", { v: m.version })); }
      else if (m.type === "demo_reset") {
        toast(t("Die Demo wurde zurückgesetzt – die Seite lädt neu …"));
        S.contestId = null; S.stationId = null; S.stationTokens = {};
        ["cl.contest", "cl.station"].forEach((k) => localStorage.removeItem(k)); save();
        setTimeout(() => location.reload(), 4000);
      }
      else if (m.type === "restarting") { toast(t("Server startet neu (Version {v}) …", { v: m.version })); setTimeout(() => location.reload(), 8000); }
      else if (m.type === "typing") { /* nur für das Operator-Fenster */ }
      else if (m.type === "update") {
        if (m.scope === "contests") await loadContests();
        else if (m.scope === "qsos") {
          if (m.station_id === S.stationId) { await loadQsos(); if (m.qso && m.by !== S.nick) { toast(`${m.by || "API"}: ${m.qso.call} ${t("geloggt")}`); Sound.play("other"); } }
          else if (m.qso && m.by !== S.nick) Sound.play("other");
          renderScoreboard();
          if ($("#view-stats").classList.contains("active")) renderContest();
          const st = S.contests.flatMap((c) => c.stations).find((s) => s.id === m.station_id);
          if (st && m.qso) { st.serial_next = Math.max(st.serial_next, m.qso.serial_sent + 1); if (st.id === S.stationId) renderStationBar(); }
        }
      }
    };
  }
  function sendStatus() { if (S.ws?.readyState === 1) S.ws.send(JSON.stringify({ type: "status", station_id: S.stationId })); }
  function renderPresence(users) {
    const names = users.map((u) => { const st = S.contests.flatMap((c) => c.stations).find((s) => s.id === u.station_id); return st ? `${u.nick}@${st.call}` : u.nick; });
    $("#online").textContent = `· ${t("online")}: ${names.join(", ")}`;
  }
  // Scrollverhalten der Chat-Listen: wer hochgescrollt hat, bleibt oben (kein Zwangsscroll); ein Knopf „↓ Neueste“ führt ans Ende
  const Scroll = {
    atBottom: (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 30,
    btn: (el) => el.parentElement?.querySelector(".jump-down"),
    update(el) { const b = this.btn(el); if (b) b.classList.toggle("hidden", this.atBottom(el) || el.scrollHeight <= el.clientHeight); },
    toBottom(el) { el.scrollTop = el.scrollHeight; this.update(el); },
    // vor dem Neuaufbau merken, danach wiederherstellen: unten bleibt unten, oben bleibt an derselben Stelle
    snapshot(el) { return { bottom: this.atBottom(el) || !el.childElementCount, top: el.scrollTop }; },
    restore(el, snap, force) { if (force || snap.bottom) el.scrollTop = el.scrollHeight; else el.scrollTop = snap.top; this.update(el); },
  };
  $$(".logwrap").forEach((w) => { const log = w.querySelector(".chat-log"); log.addEventListener("scroll", () => Scroll.update(log)); w.querySelector(".jump-down").addEventListener("click", () => Scroll.toBottom(log)); });
  async function loadChat() {
    const log = $("#chat-log"); log.innerHTML = ""; delete log.dataset.lastDay; S.chatContest = S.contestId;
    try { (await GET(`/api/chat?contest_id=${S.contestId || 0}`)).forEach(appendChat); } catch (_) { /* */ }
    Scroll.toBottom(log);
  }
  function appendChat(m) {
    const log = $("#chat-log"); const snap = Scroll.snapshot(log);
    daySeparator(log, m.ts_utc);
    log.append(el("div", { class: "m" }, el("span", { class: "t" }, fmtTime(m.ts_utc)), el("span", { class: "n" }, m.nick + ": "), m.text));
    Scroll.restore(log, snap, m.nick === S.nick);
  }
  $("#chat-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const t = $("#chat-input").value.trim();
    if (t && S.ws?.readyState === 1) { S.ws.send(JSON.stringify({ type: "chat", text: t, contest_id: S.contestId || 0 })); $("#chat-input").value = ""; }
  });

  // ------------------------------------------------------------ Chat-Reiter, Popup, ON4KST
  $$(".chat-tabs button").forEach((b) => b.addEventListener("click", () => setChatTab(b.dataset.ctab)));
  function setChatTab(tab) {
    S.kst.tab = tab; localStorage.setItem("cl.chattab", tab);
    $$(".chat-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.ctab === tab));
    $("#ctab-local").classList.toggle("active", tab === "local");
    $("#ctab-kst").classList.toggle("active", tab !== "local");
    if (tab !== "local") { S.kst.unread = 0; if (tab === "dm") S.kst.unreadDm = 0; renderKst(); $("#kst-input").focus(); }
    else S.chatUnread = 0;
    // beim Reiterwechsel immer ans Ende (der Bereich war beim Aufbau noch unsichtbar, Scrollposition daher 0)
    Scroll.toBottom($(tab === "local" ? "#chat-log" : tab === "dm" ? "#kst-dm-msgs" : "#kst-log"));
    renderKstBadges();
  }
  function renderKstBadges() {
    const b = $("#kst-badge");
    b.textContent = S.kst.unread; b.classList.toggle("hidden", !S.kst.unread);
    const bc = $("#chat-badge"); bc.textContent = S.chatUnread || 0; bc.classList.toggle("hidden", !S.chatUnread);
    const nDm = dmConversations().reduce((a, c) => a + c.unread, 0);
    const bd = $("#kst-dm-badge"); bd.textContent = nDm; bd.classList.toggle("hidden", !nDm);
  }
  $("#btn-chat-pop")?.addEventListener("click", () => window.open(`${location.pathname}?popup=chat`, "clchat", "width=480,height=780,resizable=yes"));
  if (POPUP) setChatTab(localStorage.getItem("cl.chattab") || "kst");
  const sidQ = () => `station_id=${S.stationId || 0}`;
  async function loadKst() {
    S.kst.sid = S.stationId; S.kst.msgs = []; S.kst.users = []; S.kst.status = {}; S.kst.seen = {};
    try {
      S.kst.seen = await GET(`/api/kst/seen?${sidQ()}`);
      S.kst.status = await GET(`/api/kst/status?${sidQ()}`);
      S.kst.notices = S.kst.status.notices || [];
      S.kst.macros = S.kst.status.macros || [];
      S.kst.msgs = await GET(`/api/kst/messages?${sidQ()}&limit=300`);
      S.kst.users = await GET(`/api/kst/users?${sidQ()}&my=${station()?.locator || ""}`);
    } catch (_) { /* */ }
    // Beim Stationswechsel: der zuletzt offene DM-Partner gehört evtl. zur alten Station – dann das jüngste Gespräch dieser Station zeigen
    const convs = dmConversations();
    if (!S.kst.dm || !convs.find((c) => coreOf(c.call) === coreOf(S.kst.dm))) S.kst.dm = convs[0]?.call || "";
    S.kst.dmShown = undefined;
    renderKstStatus(); renderKstUsers(); renderKst(); renderKstMacros();
  }
  function renderKstStatus() {
    const st = S.kst.status || {};
    const el_ = $("#kst-state");
    el_.textContent = `KST: ${st.state || "aus"}${st.error ? " – " + st.error : ""}`;
    el_.className = "tag " + (st.state === "verbunden" ? "me" : "");
    $("#kst-room").textContent = st.state === "verbunden" ? `${st.user} · ${st.room_name || st.room}` : (st.configured ? (st.user || "") : t("KST-Zugang bei der Station eintragen (Verwaltung)"));
    $("#kst-input").disabled = st.state !== "verbunden";
    $("#btn-kst-raw")?.classList.toggle("hidden", !S.adminToken);
    const a = $("#kst-admin-state"); if (a) a.textContent = `${st.state || "aus"}${st.error ? " – " + st.error : ""}`;
  }
  const kstUser = (call) => S.kst.users.find((u) => u.call === call) || S.kst.users.find((u) => coreOf(u.call) === coreOf(call));
  function renderKstUsers() {
    const box = $("#kst-users"); box.innerHTML = "";
    const my = station()?.locator;
    for (const u of S.kst.users) {
      const km = u.km ?? (my && u.locator ? null : null);
      box.append(el("span", { class: "u" + (u.away ? " away" : ""), title: `${u.name || ""} ${u.locator || ""}`, onclick: () => fillFromKst(u.call, u.locator) },
        u.call, el("small", {}, `${u.locator || "?"}${u.km != null ? ` ${u.km}km ${u.bearing}°` : ""}`)));
    }
    if (!S.kst.users.length) box.append(el("span", { class: "muted small" }, t("Keine Nutzerliste – „Nutzer“ drücken (max. 1 Abfrage/Minute).")));
  }
  // Rohzeilen der KST-Verbindung (letzte 500) in einem eigenen Fenster – zur Fehlersuche, nur Admin
  async function showKstRaw(stationId) {
    const w = window.open("", "kstraw");
    if (!w) return toast(t("Fenster wurde blockiert – Popups für diese Seite erlauben"), "err");
    try {
      const r = await GET(`/api/kst/raw?station_id=${stationId}`);
      w.document.title = "KST-Rohdaten";
      w.document.body.innerHTML = "";
      const pre = w.document.createElement("pre"); pre.style.cssText = "font:12px monospace;white-space:pre-wrap";
      pre.textContent = `${t("Zustand")}: ${r.state}\n\n` + (r.lines.length ? r.lines.join("\n") : t("Noch keine Zeilen vom Server."));
      w.document.body.append(pre);
    } catch (err) { w.close(); toast(err.message, "err"); }
  }
  $("#btn-kst-raw")?.addEventListener("click", () => S.stationId && showKstRaw(S.stationId));
  $("#btn-kst-users")?.addEventListener("click", async () => {
    $("#kst-users").classList.toggle("hidden");
    if (!$("#kst-users").classList.contains("hidden")) { try { S.kst.users = await GET(`/api/kst/users?${sidQ()}&my=${station()?.locator || ""}`); renderKstUsers(); if (!S.kst.users.length) await api("POST", "/api/kst/refresh_users", { station_id: S.stationId }); } catch (_) { /* */ } }
  });
  function fillFromKst(call, locator) {
    const payload = { type: "fill", call, locator: locator || "" };
    if (POPUP && BC) { BC.postMessage(payload); toast(t("{call} an den Logger übergeben", { call }), "ok"); return; }
    applyFill(payload);
  }
  function applyFill(p) {
    showView("log");
    F.call.value = p.call; S.locAuto = false; F.loc.classList.remove("auto");
    if (p.locator) { F.loc.value = p.locator; S.locAuto = true; F.loc.classList.add("auto"); } else F.loc.value = "";
    updateHints(); if (!p.locator) lookupCall(); F.nr.focus();
  }
  if (BC && !POPUP) BC.onmessage = (ev) => { if (ev.data?.type === "fill") applyFill(ev.data); };
  function dmConversations() {
    const conv = {};
    for (const m of S.kst.msgs) {
      const partner = m.own ? coreOf(m.to) : (m.to_me ? coreOf(m.call) : "");
      if (!partner) continue;
      const c = conv[partner] || (conv[partner] = { call: m.own ? m.to : m.call, last: m, unread: 0 });
      c.last = m; if (!m.own) c.call = m.call;
      if (!m.own && m.ts > (S.kst.seen[partner] || "")) c.unread++;  // gelesen = bis zur zuletzt angezeigten Nachricht
    }
    return Object.values(conv).sort((a, b) => (b.last.ts || "").localeCompare(a.last.ts || ""));
  }
  function renderDmList() {
    const box = $("#kst-dm-list"); box.innerHTML = "";
    const list = dmConversations();
    if (S.kst.dm && !list.find((c) => coreOf(c.call) === coreOf(S.kst.dm))) list.unshift({ call: S.kst.dm, last: { text: "", time: "" }, unread: 0 });
    for (const c of list) box.append(el("div", { class: "dm" + (S.kst.dm && coreOf(c.call) === coreOf(S.kst.dm) ? " active" : ""), onclick: () => setDm(c.call) },
      el("b", {}, c.call, c.unread ? el("span", { class: "new" }, c.unread) : null),
      el("span", { class: "snip" }, `${c.last.own ? "→ " : ""}${c.last.text}`), el("span", { class: "t" }, c.last.time)));
    if (!list.length) box.append(el("div", { class: "muted small", style: "padding:8px" }, t("Noch keine Kontakte – „+“ oder DM an einer Nachricht.")));
  }
  function kstFiltered() {
    const my = S.kst.msgs;
    if (S.kst.tab === "dm" && S.kst.dm) { const c = coreOf(S.kst.dm); return my.filter((m) => (m.own ? coreOf(m.to) === c : (m.to_me && coreOf(m.call) === c))); }
    return my;
  }
  function renderKst() {
    const log = $("#kst-log"); const snap = Scroll.snapshot(log);
    log.innerHTML = ""; delete log.dataset.lastDay;
    const list = kstFiltered().slice(-400);
    // Meldungen des KST-Servers (Fehler, Sperren, Hinweise) zeitlich zwischen die Nachrichten – nur im allgemeinen KST-Reiter
    const notices = S.kst.tab === "dm" ? [] : (S.kst.notices || []);
    let ni = 0;
    const addNotices = (until) => { while (ni < notices.length && (!until || notices[ni].ts <= until)) log.append(el("div", { class: "sys kst-notice" + (notices[ni].important ? " important" : "") }, `${notices[ni].ts.slice(11, 16)} ${t("Server")}: ${notices[ni++].text}`)); };
    for (const m of list) {
      const u = kstUser(m.call);
      addNotices(m.ts);
      daySeparator(log, m.ts);
      log.append(el("div", { class: "m" + (m.to_me ? " me" : "") + (m.own ? " own" : "") },
        el("span", { class: "t" }, m.time),
        el("span", { class: "c", title: (u?.locator || m.locator || "") + " " + (m.name || ""), onclick: () => fillFromKst(m.call, u?.locator || m.locator) }, m.call),
        m.to ? el("span", { class: "to" }, `(${m.to})`) : null,
        el("span", { class: "txt" }, m.text),
        el("span", { class: "act" }, el("button", { class: "ghost", title: "DM", onclick: () => setDm(m.call) }, "DM"))));
    }
    addNotices("");
    if (!list.length && !notices.length) log.append(el("div", { class: "sys" }, t("Keine Nachrichten.")));
    Scroll.restore(log, snap, false);
    const dmMode = S.kst.tab === "dm";
    $("#kst-dm-pane").classList.toggle("hidden", !dmMode);
    $("#kst-log-wrap").classList.toggle("hidden", dmMode);
    if (dmMode) {
      if (S.kst.dm) { const lastIn = [...list].reverse().find((m) => !m.own); const k = coreOf(S.kst.dm);
        if (lastIn && (S.kst.seen[k] || "") < lastIn.ts) { S.kst.seen[k] = lastIn.ts; api("POST", "/api/kst/seen", { station_id: S.stationId, partner: k, ts: lastIn.ts }).catch(() => {}); } }
      renderDmList();
      const msgs = $("#kst-dm-msgs"); const dmSnap = Scroll.snapshot(msgs); const dmChanged = S.kst.dmShown !== S.kst.dm; S.kst.dmShown = S.kst.dm; msgs.innerHTML = ""; delete msgs.dataset.lastDay;
      const u = S.kst.dm ? kstUser(S.kst.dm) : null;
      $("#kst-dm-head").innerHTML = "";
      if (S.kst.dm) {
        const dmLoc = u?.locator || list.find((m) => !m.own && m.locator)?.locator || "";
        $("#kst-dm-head").append(el("b", { class: "c", title: t("ins Log übernehmen"), onclick: () => fillFromKst(S.kst.dm, dmLoc) }, S.kst.dm), ` ${u?.name || ""} ${dmLoc}${u?.km != null ? ` · ${u.km} km ${u.bearing}°` : ""}`,
          el("button", { type: "button", class: "ghost small", style: "margin-left:auto", onclick: () => fillFromKst(S.kst.dm, dmLoc) }, "→ " + t("Log")));
        for (const m of list) { daySeparator(msgs, m.ts); msgs.append(el("div", { class: "m" + (m.own ? " own" : "") }, el("span", { class: "t" }, m.time),
          m.own ? el("span", { class: "c" }, t("ich")) : el("span", { class: "c", title: t("ins Log übernehmen"), onclick: () => fillFromKst(m.call, m.locator || dmLoc) }, m.call), el("span", { class: "txt" }, m.text))); }
        if (!list.length) msgs.append(el("div", { class: "sys" }, t("Noch keine Nachrichten in diesem Gespräch.")));
        Scroll.restore(msgs, dmSnap, dmChanged);
      } else $("#kst-dm-head").textContent = t("Kontakt wählen");
      $("#kst-input").placeholder = S.kst.dm ? t("Nachricht an {call} …", { call: S.kst.dm }) : t("Erst Kontakt wählen");
    } else $("#kst-input").placeholder = t("Nachricht an alle im KST-Chat …");
    renderKstBadges();
  }
  function setDm(call) { S.kst.dm = call; if (S.kst.tab !== "dm") setChatTab("dm"); renderKst(); $("#kst-input").focus(); }
  $("#btn-dm-new")?.addEventListener("click", () => { const c = (prompt(t("Rufzeichen für neues Gespräch:")) || "").trim().toUpperCase(); if (c) setDm(c); });
  $("#kst-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    let text = $("#kst-input").value.trim(); if (!text) return;
    if (S.kst.tab === "dm") { if (!S.kst.dm) return toast(t("Erst Kontakt wählen"), "err"); if (!text.startsWith("/")) text = `/CQ ${S.kst.dm} ${text}`; }
    try { await api("POST", "/api/kst/send", { text, station_id: S.stationId }); $("#kst-input").value = ""; } catch (err) { toast(err.message, "err"); }
  });
  // Ziel nur im DM-Reiter – im allgemeinen KST-Reiter gehen Texte an alle
  function kstTarget() { return (S.kst.tab === "dm" && S.kst.dm) || ""; }
  function expandKst(text) {
    const st = station() || {}; const call = kstTarget(); const u = call ? kstUser(call) : null;
    return text.replace(/\{(\w+)\}/g, (_, k) => ({ call, name: u?.name?.split(" ")[0] || "", loc: u?.locator || "", mycall: st.call || "", myloc: st.locator || "", band: (st.band || "").replace("MHz", " MHz"), nick: S.nick })[k] ?? `{${k}}`);
  }
  function renderKstMacros() {
    const box = $("#kst-macros"); box.innerHTML = "";
    for (const m of S.kst.macros) box.append(el("button", { type: "button", class: "ghost", title: m.text, onclick: async () => {
      let text = expandKst(m.text).replace(/\s{2,}/g, " ").trim();
      if (S.kst.tab === "dm") { if (!S.kst.dm) return toast(t("Erst Kontakt wählen"), "err"); if (!text.startsWith("/")) text = `/CQ ${S.kst.dm} ${text}`; }
      try { await api("POST", "/api/kst/send", { text, station_id: S.stationId }); } catch (err) { toast(err.message, "err"); }
    } }, m.label));
    box.append(el("button", { type: "button", class: "ghost small", onclick: kstMacroEditor }, "✎"));
  }
  function kstMacroEditor() {
    const rows = S.kst.macros.length ? S.kst.macros : [{ label: "", text: "" }];
    const box = modal(el("div", {}, el("h3", {}, t("KST-Textbausteine")),
      el("p", { class: "muted small" }, t("Im KST-Reiter gehen die Texte an alle (keine Adressierung). Im DM-Reiter gehen sie an den offenen Kontakt; dort gelten {call} {name} {loc}. Immer: {mycall} {myloc} {band}. Gilt für alle Operatoren.")),
      el("form", { id: "kst-macro-form", class: "stack" },
        el("div", { id: "kst-macro-rows", class: "stack" }, rows.map((m) => macroRow(m))),
        el("div", { class: "row" }, el("button", { class: "primary" }, t("Speichern")), el("button", { type: "button", class: "ghost", onclick: () => $("#kst-macro-rows").append(macroRow({ label: "", text: "" })) }, "+"), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Abbrechen"))))));
    function macroRow(m) { return el("div", { class: "row" }, el("input", { class: "km-label", value: m.label, placeholder: t("Knopf"), style: "width:90px" }), el("input", { class: "km-text", value: m.text, placeholder: "/CQ {call} …", style: "flex:1" }), el("button", { type: "button", class: "ghost danger", onclick: (e) => e.target.closest(".row").remove() }, "✕")); }
    box.querySelector("#kst-macro-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const out = $$("#kst-macro-rows .row").map((r) => ({ label: r.querySelector(".km-label").value.trim(), text: r.querySelector(".km-text").value.trim() })).filter((m) => m.label && m.text);
      try { await api("POST", "/api/settings", { kst_macros: out }); S.kst.macros = out; renderKstMacros(); closeModal(); toast(t("Gespeichert"), "ok"); } catch (err) { toast(err.message, "err"); }
    });
  }
  // Rundruf: Nutzer im Umkreis anschreiben, die noch nicht im Log sind
  $("#btn-kst-rundruf")?.addEventListener("click", rundrufDialog);
  async function rundrufDialog() {
    const st = station(); if (!st) return toast(t("Keine Station gewählt"), "err");
    const box = modal(el("div", {}, el("h3", {}, t("Rundruf – noch nicht gearbeitete Stationen anschreiben")),
      el("p", { class: "muted small" }, t("KST-Nutzer mit Locator im Umkreis von {loc}, die in diesem Log noch fehlen und von dieser Station noch keine Nachricht bekommen haben. Jeder Empfänger bekommt eine eigene /CQ-Nachricht, gesendet mit 2 s Abstand.", { loc: st.locator })),
      el("div", { class: "row rr-top" },
        lab(t("Umkreis km"), el("input", { id: "rr-km", type: "number", value: localStorage.getItem("cl.rr.km") || 300, min: 10, max: 2000, style: "width:90px" })),
        lab(t("max. Anzahl"), el("input", { id: "rr-n", type: "number", value: localStorage.getItem("cl.rr.n") || 10, min: 1, max: 60, style: "width:80px" })),
        el("label", { class: "check" }, el("input", { id: "rr-away", type: "checkbox" }), t("abwesende (Klammer) auch")),
        el("button", { type: "button", class: "ghost", onclick: loadCands }, t("Liste laden")),
        el("button", { type: "button", class: "ghost", id: "rr-next", title: t("Auswahl weiterdrehen: die nächsten noch nicht angeschriebenen Kandidaten ankreuzen") }, t("Nächste →"))),
      el("div", { class: "row rr-top" },
        lab(t("Gespeicherte Rundruf-Texte"), el("select", { id: "rr-tpl", style: "max-width:420px", onchange: (e) => { if (e.target.value) box.querySelector("#rr-text").value = e.target.value; } }, el("option", { value: "" }, t("– Text wählen –")))),
        el("button", { type: "button", class: "ghost", title: t("aktuellen Text in die Liste aufnehmen"), onclick: () => saveTexts([...rrTexts.filter((x) => x !== box.querySelector("#rr-text").value.trim()), box.querySelector("#rr-text").value.trim()]) }, t("Text speichern")),
        el("button", { type: "button", class: "ghost danger", title: t("gewählten Text aus der Liste entfernen"), onclick: () => { const v = box.querySelector("#rr-tpl").value; if (v) saveTexts(rrTexts.filter((x) => x !== v)); } }, "✕")),
      lab(t("Text (Platzhalter {call} {name} {loc} {mycall} {myloc} {band}) – jeder Empfänger bekommt ihn als /CQ-Nachricht"), el("input", { id: "rr-text", value: localStorage.getItem("cl.rr.text") || "" })),
      el("div", { id: "rr-list", class: "rundruf-list stack" }, el("div", { class: "muted small" }, "…")),
      el("div", { class: "row rr-bottom" }, el("button", { type: "button", class: "primary", id: "rr-send" }, t("An ausgewählte senden")), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Schließen")), el("span", { id: "rr-status", class: "muted small grow" })),
      el("div", { id: "rr-sent", class: "rundruf-sent muted small" })));
    box.classList.add("wide");
    let rrTexts = [];
    function renderTexts() {
      const sel = box.querySelector("#rr-tpl"); const cur = box.querySelector("#rr-text").value.trim(); sel.innerHTML = "";
      sel.append(el("option", { value: "" }, rrTexts.length ? t("– Text wählen –") : t("– noch keine gespeichert –")));
      for (const x of rrTexts) sel.append(el("option", { value: x, selected: x === cur ? 1 : null }, x));
    }
    async function saveTexts(list) {
      if (!list.length && !rrTexts.length) return;
      try { rrTexts = await api("POST", "/api/kst/rundruf_texts", { texts: list }); renderTexts(); toast(t("Rundruf-Texte gespeichert"), "ok"); } catch (err) { toast(err.message, "err"); }
    }
    GET("/api/kst/rundruf_texts").then((l) => { rrTexts = l; renderTexts(); if (!box.querySelector("#rr-text").value && l.length) box.querySelector("#rr-text").value = l[0]; }).catch(() => {});
    // Rotation: S.rrSent merkt sich (je Station, bis zum Neuladen der Seite) wer schon angeschrieben wurde,
    // rrOffset zeigt auf den nächsten noch offenen Kandidaten; „Nächste →“ dreht die Auswahl weiter.
    S.rrSent = S.rrSent || {}; const sentSet = (S.rrSent[st.id] = S.rrSent[st.id] || new Set());
    let cands = [], rrOffset = 0;
    function selectWindow() {
      const n = Number(box.querySelector("#rr-n").value) || 10;
      const open = cands.filter((u) => !sentSet.has(u.call));
      if (!open.length) { $$("#rr-list .rr-sel").forEach((cb) => { cb.checked = false; }); box.querySelector("#rr-status").textContent = `${cands.length} ${t("Kandidaten")} – ${t("alle bereits angeschrieben")}`; return; }
      if (rrOffset >= open.length) rrOffset = 0;
      const pick = new Set(open.slice(rrOffset, rrOffset + n).map((u) => u.call));
      $$("#rr-list .rr-sel").forEach((cb) => { cb.checked = pick.has(cb.value); cb.closest("label").classList.toggle("sent", sentSet.has(cb.value)); });
      const first = box.querySelector("#rr-list .rr-sel:checked"); if (first) first.closest("label").scrollIntoView({ block: "nearest" });
      box.querySelector("#rr-status").textContent = `${cands.length} ${t("Kandidaten")}, ${open.length} ${t("offen")} – ${t("Auswahl")} ${rrOffset + 1}–${Math.min(rrOffset + n, open.length)}`;
    }
    async function loadCands() {
      const km = Number(box.querySelector("#rr-km").value) || 300, n = Number(box.querySelector("#rr-n").value) || 10, away = box.querySelector("#rr-away").checked ? 1 : 0;
      localStorage.setItem("cl.rr.km", km); localStorage.setItem("cl.rr.n", n);
      const list = box.querySelector("#rr-list"); list.innerHTML = ""; rrOffset = 0;
      try {
        cands = await GET(`/api/kst/candidates?station_id=${st.id}&max_km=${km}&include_away=${away}`);
        cands.forEach((u) => list.append(el("label", {}, el("input", { type: "checkbox", class: "rr-sel", value: u.call }), el("b", {}, u.call), `${u.locator} ${u.name || ""}`, el("span", { class: "muted" }, `${u.km} km · ${u.bearing}°`))));
        if (!cands.length) { list.append(el("div", { class: "muted small" }, t("Niemand gefunden – Nutzerliste aktuell? (Knopf „Nutzer“, max. 1 Abfrage/Minute)"))); box.querySelector("#rr-status").textContent = ""; return; }
        selectWindow();
      } catch (err) { list.append(el("div", { class: "muted small" }, err.message)); }
    }
    box.querySelector("#rr-next").addEventListener("click", () => {
      if (!cands.length) return loadCands();
      const n = Number(box.querySelector("#rr-n").value) || 10, open = cands.filter((u) => !sentSet.has(u.call)).length;
      if (open <= n) { selectWindow(); return toast(open ? t("Alle {n} offenen Kandidaten sind schon ausgewählt – Umkreis vergrößern oder erst senden.", { n: open }) : t("Alle Kandidaten wurden bereits angeschrieben – Umkreis vergrößern oder Liste neu laden."), "err"); }
      rrOffset += n;
      if (rrOffset >= open) { rrOffset = 0; toast(t("Ende der Liste – wieder von vorn")); }
      selectWindow();
    });
    box.querySelector("#rr-send").addEventListener("click", async () => {
      const calls = $$("#rr-list .rr-sel:checked").map((c) => c.value); const text = box.querySelector("#rr-text").value.trim();
      if (!calls.length || !text) return toast(t("Empfänger und Text angeben"), "err");
      localStorage.setItem("cl.rr.text", text);
      box.querySelector("#rr-sent").innerHTML = "";
      calls.forEach((c) => sentSet.add(c));
      box.querySelector("#rr-status").textContent = `${t("Sende an")} ${calls.length}: ${calls.join(", ")} …`;
      try { await api("POST", "/api/kst/broadcast", { calls, text, station_id: st.id }); } catch (err) { box.querySelector("#rr-status").textContent = err.message; toast(err.message, "err"); }
    });
    loadCands();
  }
  // Verwaltung: Ergebnislisten-Archiv – alle Quellen (DARC UKW/KW, IARU über OK2KKW), alle Jahre; Import läuft im Hintergrund
  const Arch = { entries: {}, timer: null };
  // „schon importiert“ gilt nur für dieselben Importregeln: wurde eine Liste ohne „Stationen ohne Locator neu aufnehmen“
  // importiert und ist das jetzt eingeschaltet, ist sie wieder offen (die Stationen ohne Locator kamen damals nicht mit)
  const archDone = (c) => !!c.dataset.done && (c.dataset.bare === "1" || !$("#arch-bare").checked);
  const archIds = () => { const onlyNew = $("#arch-only-new").checked; return $$(".arch-sel:checked").filter((c) => !(onlyNew && archDone(c))).map((c) => c.dataset.id); };
  function archRefreshDone() {
    $$(".arch-sel").forEach((c) => {
      const lab = c.closest("label"), d = archDone(c);
      lab.classList.toggle("done", d);
      const mark = lab.querySelector(".arch-mark");
      if (mark) mark.textContent = c.dataset.done ? (d ? ` ✓ ${c.dataset.at}` : ` ✓ ${c.dataset.at} – ${t("ohne Stationen ohne Locator, wird erneut importiert")}`) : "";
    });
    archCount();
  }
  const archCount = () => { const n = archIds().length; $("#btn-arch-import").textContent = n ? t("{n} Listen importieren", { n }) : t("Ausgewählte importieren"); $("#btn-arch-import").disabled = !n; };
  function archSourceBlock(src, entries) {
    const groups = {}; entries.forEach((e) => (groups[e.group] ||= []).push(e));
    const years = entries.map((e) => e.year).filter(Boolean);
    const srcCb = el("input", { type: "checkbox", class: "arch-src" });
    const done = entries.filter((e) => e.done).length;
    const box = el("details", { class: "arch-src-box" }, el("summary", {}, srcCb, " ", el("b", {}, src.name),
      el("span", { class: "muted small" }, ` · ${entries.length} ${t("Listen")}` + (years.length ? ` · ${Math.min(...years)}–${Math.max(...years)}` : "") + (done ? ` · ${done} ${t("schon importiert")}` : ""))));
    srcCb.addEventListener("click", (ev) => { ev.stopPropagation(); box.querySelectorAll(".arch-sel, .arch-grp").forEach((c) => { c.checked = srcCb.checked; }); archCount(); });
    for (const [g, list] of Object.entries(groups)) {
      const gcb = el("input", { type: "checkbox", class: "arch-grp" });
      const items = el("div", { class: "arch-items" }, list.map((e) => el("label", { class: "arch-item" + (e.done ? " done" : ""), title: e.url },
        el("input", { type: "checkbox", class: "arch-sel", "data-id": e.id, "data-done": e.done ? "1" : "", "data-bare": e.done?.bare ? "1" : "", "data-at": e.done?.at || "" }), " ", e.label.startsWith(g) ? e.label.slice(g.length).trim() || e.label : e.label,
        el("span", { class: "muted small arch-mark" }, e.done ? ` ✓ ${e.done.at}` : ""))));
      gcb.addEventListener("change", () => { items.querySelectorAll(".arch-sel").forEach((c) => { c.checked = gcb.checked; }); archCount(); });
      box.append(el("div", { class: "arch-group" }, el("label", { class: "arch-gl" }, gcb, " ", el("b", {}, g), el("span", { class: "muted small" }, ` (${list.length})`)), items));
    }
    box.addEventListener("change", archCount);
    return box;
  }
  $("#btn-arch-scan")?.addEventListener("click", async () => {
    const sum = $("#arch-summary"), tree = $("#arch-tree");
    try {
      const r = await GET("/api/results/sources");
      tree.innerHTML = ""; tree.classList.remove("hidden"); Arch.entries = {};
      // alle Quellen gleichzeitig abfragen; Anzeige in fester Reihenfolge, sobald eine Quelle fertig ist
      const slots = r.sources.map((src) => { const d = el("div", { class: "muted small" }, `${src.name} …`); tree.append(d); return d; });
      let left = r.sources.length;
      sum.textContent = t("Suche Listen in {n} Quellen gleichzeitig …", { n: left });
      await Promise.allSettled(r.sources.map(async (src, k) => {
        try { const res = await api("POST", "/api/results/list", { source: src.key }); Arch.entries[src.key] = res.entries; slots[k].replaceWith(archSourceBlock(src, res.entries)); }
        catch (err) { slots[k].className = "warn small"; slots[k].textContent = `${src.name}: ${err.message}`; }
        finally { left -= 1; if (left) sum.textContent = t("Suche Listen … noch {n} Quellen", { n: left }); }
      }));
      const all = Object.values(Arch.entries).flat();
      sum.textContent = t("{n} Listen gefunden, {d} davon schon importiert", { n: all.length, d: all.filter((e) => e.done).length });
      $("#arch-actions").classList.remove("hidden"); archRefreshDone();
    } catch (err) { sum.textContent = err.message; toast(err.message, "err"); }
  });
  $("#arch-only-new")?.addEventListener("change", archCount);
  $("#arch-bare")?.addEventListener("change", archRefreshDone);
  $("#btn-arch-import")?.addEventListener("click", async () => {
    const ids = archIds(); if (!ids.length) return;
    if (ids.length > 40 && !confirm(t("{n} Listen laden? Das dauert etwa {m} Minuten und läuft im Hintergrund weiter.", { n: ids.length, m: Math.max(1, Math.round(ids.length * 1.5 / 60)) }))) return;
    try { await api("POST", "/api/results/import", { ids, without_locator: $("#arch-bare").checked }); Arch.lastIds = ids; archPoll(); } catch (err) { toast(err.message, "err"); }
  });
  $("#btn-arch-cancel")?.addEventListener("click", () => api("POST", "/api/results/job/cancel", {}).catch(() => {}));
  async function archPoll(quiet) {
    clearTimeout(Arch.timer);
    let j; try { j = await GET("/api/results/job"); } catch { return; }
    if (!j || (!j.running && (quiet || !j.total))) { if (!quiet && j && !j.running) $("#arch-job").classList.add("hidden"); if (quiet) return; }
    $("#arch-job").classList.remove("hidden");
    $("#arch-bar").style.width = `${Math.round(100 * (j.done || 0) / Math.max(1, j.total || 1))}%`;
    const fmt = (n) => (n || 0).toLocaleString("de");
    const act = $("#arch-active"); act.innerHTML = ""; (j.running ? j.active || [] : []).forEach((x) => act.append(el("div", {}, "⟳ " + x)));
    $("#arch-status").textContent = (j.running ? `${j.done}/${j.total} ${t("Listen fertig")} · ` : `${t("Fertig")}: ${j.done}/${j.total} ${t("Listen")} · `) +
      t("{a} neu, {b} aktualisiert, {c} DOK ergänzt", { a: fmt(j.new), b: fmt(j.known), c: fmt(j.dok) }) + (j.skipped ? ` · ${fmt(j.skipped)} ${t("ohne Locator übersprungen")}` : "") +
      (j.errors?.length ? ` · ${j.errors.length} ${t("Fehler")} (${j.errors[0].label}: ${j.errors[0].error})` : "") + ` · ${t("Stationsdatenbank")}: ${fmt(j.callbook_count)}`;
    $("#btn-arch-cancel").classList.toggle("hidden", !j.running);
    if (j.running) Arch.timer = setTimeout(() => archPoll(), 1200);
    else if (!quiet) {
      toast(t("Ergebnislisten importiert"), "ok"); renderCallbook();
      // erledigte Listen gleich als importiert markieren (abgebrochene/fehlerhafte bleiben offen)
      const failed = new Set((j.errors || []).map((e) => e.id)); const today = new Date().toISOString().slice(0, 10);
      (j.done_ids || []).filter((id) => !failed.has(id)).forEach((id) => {
        const cb = $(`.arch-sel[data-id="${CSS.escape(id)}"]`); if (!cb) return;
        cb.dataset.done = "1"; cb.dataset.at = today; cb.dataset.bare = j.bare ? "1" : ""; cb.checked = false;
      });
      archRefreshDone();
    }
  }

  // automatischer Archiv-Import (einmal am Tag auf dem Server)
  async function archAutoLoad() {
    if (!S.info?.maintainer || !S.adminToken || !$("#arch-auto-on")) return;
    let c; try { c = await GET("/api/results/auto"); } catch (_) { return; }
    $("#arch-auto-on").checked = !!c.on; $("#arch-auto-logs").checked = !!c.logs; $("#arch-auto-bare").checked = !!c.bare;
    $("#arch-auto-last").textContent = c.last ? `${t("zuletzt")} ${fmtDate(c.last)}: ${c.last_result}` : "";
  }
  ["#arch-auto-on", "#arch-auto-logs", "#arch-auto-bare"].forEach((id) => $(id)?.addEventListener("change", async () => {
    try { await api("POST", "/api/results/auto", { on: $("#arch-auto-on").checked, logs: $("#arch-auto-logs").checked, bare: $("#arch-auto-bare").checked }); toast(t("Gespeichert"), "ok"); }
    catch (err) { toast(err.message, "err"); }
  }));
  $("#btn-arch-auto-run")?.addEventListener("click", async () => {
    try { const r = await api("POST", "/api/results/auto/run", {}); toast(r.result); await archAutoLoad(); archPoll(); } catch (err) { toast(err.message, "err"); }
  });

  // ------------------------------------------------------------ Statistik
  async function renderStats() {
    const root = $("#stats-root"); root.innerHTML = "";
    if (!S.stationId) { root.append(el("p", { class: "muted" }, t("Keine Station ausgewählt."))); return; }
    let st; try { st = await GET(`/api/stations/${S.stationId}/stats`); } catch (e) { return; }
    const s = st.summary; const own = station();
    $("#stats-title").textContent = `${t("Station")} ${own?.call || ""} ${own?.band || ""}`;
    root.append(el("div", { class: "card kpis stat-card" },
      kpi(s.qsos - s.dupes, t("gültige QSOs")), kpi((s.score ?? s.points ?? 0).toLocaleString("de"), s.multiplier != null ? `${t("Punkte")} (${(s.points || 0).toLocaleString("de")} × ${s.multiplier})` : t("Punkte")), kpi(s.squares, t("Großfelder")),
      kpi(s.countries, t("Länder")), kpi(s.avg_km, t("Ø km / QSO")), kpi(s.dupes, t("Dupes")),
      kpi(s.odx ? `${s.odx.call} · ${s.odx.km} km` : "–", `ODX (${s.odx?.locator || ""})`, "wide")));
    const mapCard = card(t("Karte aller QSOs und Großfelder"), el("div", { id: "map-stats", class: "map tall" })); mapCard.style.gridColumn = "1 / -1"; root.append(mapCard);
    if (Maps["map-stats"]) { try { Maps["map-stats"].map.remove(); } catch (_) { /* */ } delete Maps["map-stats"]; }  // altes Element ist weg – Karte neu anlegen
    setTimeout(() => {
      const m = makeMap("map-stats"); if (!m) return;
      m.map.invalidateSize(); m.layer.clearLayers();
      // gearbeitete Großfelder (JO31 …) als Rechtecke mit QSO-Zahl
      for (const sq of st.squares) {
        const c = locToLatLon(sq.square); if (!c) continue;
        // Rufzeichen dieses Großfelds: beim Hovern die ersten, beim Klicken alle (mit Locator und km)
        const inSq = S.qsos.filter((q) => !q.dupe && q.square === sq.square).sort((a, b) => b.km - a.km);
        const calls = inSq.map((q) => q.call); const shown = calls.slice(0, 12).join(", ") + (calls.length > 12 ? ` … (+${calls.length - 12})` : "");
        const popup = el("div", { class: "sq-popup" }, el("b", {}, `${sq.square} · ${sq.qsos} QSOs · ${sq.points} ${t("Punkte")}`),
          el("div", { class: "sq-calls" }, inSq.map((q) => el("span", { class: "sq-call", title: `${fmtTime(q.ts_utc)} UTC` }, `${q.call} `, el("small", { class: "muted" }, `${q.locator} ${q.km} km`)))));
        L.rectangle([[c[0] - 0.5, c[1] - 1], [c[0] + 0.5, c[1] + 1]], { color: "#ffb347", weight: 1, fillColor: "#ffb347", fillOpacity: 0.12 + Math.min(0.4, sq.qsos / 40) })
          .bindTooltip(`${sq.square}: ${sq.qsos} QSOs, ${sq.points} ${t("Punkte")}<br><span class="small">${esc(shown)}</span>`, { sticky: true }).bindPopup(popup, { maxWidth: 420 }).addTo(m.layer);
        L.marker(c, { icon: L.divIcon({ className: "map-sq-label", html: `${sq.square} · ${sq.qsos}`, iconAnchor: [28, 7] }), interactive: false }).addTo(m.layer);
      }
      drawQsoDots(m, S.qsos);
      const a = locToLatLon(own?.locator); if (a) L.circleMarker(a, { radius: 7, color: "#3fb3ff", fillColor: "#3fb3ff", fillOpacity: 1 }).bindTooltip(`${t("Eigene Station")} ${own.locator}`).addTo(m.layer);
      const pts = S.qsos.filter((q) => !q.dupe).map((q) => locToLatLon(q.locator)).filter(Boolean);
      if (pts.length) m.map.fitBounds(L.latLngBounds(pts.concat(a ? [a] : [])), { padding: [20, 20] }); else if (a) m.map.setView(a, 6);
    }, 50);
    const c1 = card(t("QSOs und Punkte pro Stunde"), barChart(st.per_hour.map((h) => ({ label: h.hour.slice(11) + "h", a: h.qsos, b: h.points })), t("QSOs"), t("Punkte"))); c1.classList.add("wide2"); root.append(c1);
    const c2 = card(t("Entfernungsverteilung (km)"), barChart(st.distance.map((d) => ({ label: d.range, a: d.qsos, b: d.points })), t("QSOs"), t("Punkte"))); c2.classList.add("wide2"); root.append(c2);
    root.append(card(t("Richtungsverteilung von {loc}", { loc: own?.locator || "" }), rose(st.bearings)));
    root.append(card(t("Top 10 Entfernungen"), table([t("Call"), t("Locator"), "km", t("Pkt"), "UTC"], st.top.map((q) => [q.call, q.locator, q.km, q.points, fmtTime(q.ts_utc)]))));
    const csq = card(`${t("Großfelder")} (${st.squares.length})`, table([t("Feld"), t("QSOs"), t("Punkte")], st.squares.map((q) => [q.square, q.qsos, q.points]))); csq.querySelector(".table-wrap")?.classList.add("tall"); root.append(csq);
    root.append(card(t("Länder"), table([t("Land"), t("QSOs"), t("Punkte"), t("ODX km")], st.countries.map((c) => [c.country, c.qsos, c.points, c.odx]))));
    root.append(card(t("Operatoren"), table([t("Nick"), t("QSOs"), t("Punkte")], st.operators.map((o) => [o.nick || "–", o.qsos, o.points]))));
  }
  const kpi = (v, l, cls = "") => el("div", { class: `kpi ${cls}` }, el("b", {}, v), el("span", {}, l));
  const card = (title, body) => el("div", { class: "card stat-card" }, el("h3", {}, title), body);
  function table(head, rows) {
    const t = el("table", { class: "compact" }, el("thead", {}, el("tr", {}, head.map((h) => el("th", {}, h)))));
    const tb = el("tbody"); rows.forEach((r) => tb.append(el("tr", {}, r.map((c) => el("td", { class: typeof c === "number" ? "num" : "" }, c)))));
    t.append(tb);
    return el("div", { class: "table-wrap" }, rows.length ? t : el("p", { class: "muted" }, t("Noch keine Daten.")));
  }
  function barChart(data, la, lb) {
    if (!data.length) return el("p", { class: "muted" }, t("Noch keine Daten."));
    const W = 600, H = 220, P = 30, bw = (W - 2 * P) / data.length;
    const maxA = Math.max(1, ...data.map((d) => d.a)), maxB = Math.max(1, ...data.map((d) => d.b));
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", `0 0 ${W} ${H + 20}`); svg.classList.add("chart");
    const add = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text != null) n.textContent = text; svg.append(n); return n; };
    add("line", { x1: P, y1: H, x2: W - P, y2: H, class: "axis" });
    data.forEach((d, i) => {
      const x = P + i * bw;
      const ha = (d.a / maxA) * (H - 30), hb = (d.b / maxB) * (H - 30);
      add("rect", { x: x + 2, y: H - ha, width: bw / 2 - 3, height: ha, class: "bar", rx: 2 }).append(Object.assign(document.createElementNS(ns, "title"), { textContent: `${d.label}: ${d.a} ${la}` }));
      add("rect", { x: x + bw / 2 + 1, y: H - hb, width: bw / 2 - 3, height: hb, class: "bar pts", rx: 2 }).append(Object.assign(document.createElementNS(ns, "title"), { textContent: `${d.label}: ${d.b} ${lb}` }));
      if (d.a) add("text", { x: x + bw / 4, y: H - ha - 3, class: "lbl", "text-anchor": "middle" }, d.a);
      // lange Beschriftungen (z. B. 300-400) versetzt in zwei Reihen, damit nichts überlappt
      const long = data.some((q) => String(q.label).length > 4);
      if (data.length <= 30 || i % 2 === 0) add("text", { x: x + bw / 2, y: H + (long && i % 2 ? 28 : 13), class: "lbl", "text-anchor": "middle" }, d.label);
    });
    if (data.some((q) => String(q.label).length > 4)) svg.setAttribute("viewBox", `0 0 ${W} ${H + 36}`);
    add("text", { x: P, y: 12, class: "lbl" }, `■ ${la} (${t("blau")})   ■ ${lb} (${t("grün")})`);
    return svg;
  }
  function rose(sectors) {
    const ns = "http://www.w3.org/2000/svg", R = 100, C = 120;
    const svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", "0 0 240 240"); svg.classList.add("rose", "chart");
    const add = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text != null) n.textContent = text; svg.append(n); return n; };
    [0.33, 0.66, 1].forEach((f) => add("circle", { cx: C, cy: C, r: R * f }));
    const max = Math.max(1, ...sectors.map((s) => s.points));
    sectors.forEach((s) => {
      const r = (s.points / max) * R; if (!r) return;
      const a0 = ((s.sector - 90) * Math.PI) / 180, a1 = ((s.sector + 30 - 90) * Math.PI) / 180;
      const p = add("path", { d: `M${C},${C} L${C + r * Math.cos(a0)},${C + r * Math.sin(a0)} A${r},${r} 0 0 1 ${C + r * Math.cos(a1)},${C + r * Math.sin(a1)} Z` });
      p.append(Object.assign(document.createElementNS(ns, "title"), { textContent: `${s.sector}–${s.sector + 30}°: ${s.qsos} QSOs, ${s.points} ${t("Punkte")}` }));
    });
    [["N", 0], ["O", 90], ["S", 180], ["W", 270]].forEach(([l, d]) => { const a = ((d - 90) * Math.PI) / 180; add("text", { x: C + (R + 12) * Math.cos(a), y: C + (R + 12) * Math.sin(a) + 4, "text-anchor": "middle" }, l); });
    return svg;
  }

  // ------------------------------------------------------------ Contest gesamt (alle Stationen)
  async function renderContest() {
    const root = $("#contest-root"); root.innerHTML = "";
    const c = contest(); $("#contest-title").textContent = c ? c.name : t("Kein Contest");
    if (!c) return;
    let st; try { st = await GET(`/api/contests/${c.id}/stats`); } catch (_) { return; }
    root.append(el("div", { class: "card kpis big", style: "grid-column: 1 / -1" },
      kpi(st.total_qsos, t("QSOs gesamt")), kpi((st.total_score ?? st.total_points).toLocaleString("de"), t("Punkte gesamt")), kpi(st.rate_last_hour, t("QSOs letzte Stunde")), kpi(st.unique_calls, t("verschiedene Calls")),
      kpi(st.unique_squares, t("Großfelder (alle Bänder)")), kpi(st.unique_countries, t("Länder")), kpi(st.bands.length, t("Bänder aktiv")),
      kpi(c.end_utc ? $("#countdown").textContent || "–" : "–", t("Restzeit"))));
    const cs = card(t("Stationen / Bänder"), table([t("Station"), t("Band"), t("QSOs"), t("Punkte"), t("Felder"), "ODX km", t("ODX-Call"), "/h"],
      st.stations.map((s) => { const o = st.odx.find((x) => x.band === s.band); return [s.call, s.band, s.qsos - s.dupes, s.score ?? s.points ?? 0, s.squares, s.odx_km || 0, o ? `${o.call} ${o.locator}` : "–", s.rate_last_hour]; }))); cs.classList.add("wide2"); root.append(cs);
    // Stundenverlauf je Band (gestapelt)
    const hours = [...new Set(st.per_hour.map((h) => h.hour))].sort();
    const bands = [...new Set(st.per_hour.map((h) => h.band))];
    const ch = card(t("QSOs pro Stunde je Band"), stackedChart(hours, bands, st.per_hour)); ch.classList.add("wide2"); root.append(ch);
    const feed = el("div", { class: "feed table-wrap" }, table(["UTC", t("Station"), t("Band"), t("Call"), t("Locator"), "km", t("Pkt"), "Op"],
      st.recent.map((q) => [fmtTime(q.ts_utc), q.own_call, q.band, q.call + (q.dupe ? t(" (D)") : ""), q.locator, q.km, q.points, q.logged_by])));
    const cf = card(t("Letzte QSOs (alle Stationen)"), feed); cf.classList.add("wide2"); root.append(cf);
    root.append(card(t("Länder (alle Bänder)"), table([t("Land"), t("QSOs"), t("Punkte"), t("ODX km")], st.countries.map((x) => [x.country, x.qsos, x.points, x.odx]))));
    root.append(card(t("Operatoren (alle Bänder)"), table([t("Nick"), t("QSOs"), t("Punkte")], st.operators.map((o) => [o.nick || "–", o.qsos, o.points]))));
  }
  function stackedChart(hours, bands, rows) {
    if (!hours.length) return el("p", { class: "muted" }, t("Noch keine Daten."));
    const W = 600, H = 220, P = 30, bw = (W - 2 * P) / hours.length, ns = "http://www.w3.org/2000/svg";
    const colors = ["#3fb3ff", "#3ddc84", "#ffb347", "#ff5c6c", "#b48cff", "#6ee7e7"];
    const totals = hours.map((h) => rows.filter((r) => r.hour === h).reduce((a, r) => a + r.qsos, 0));
    const max = Math.max(1, ...totals);
    const svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", `0 0 ${W} ${H + 20}`); svg.classList.add("chart");
    const add = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text != null) n.textContent = text; svg.append(n); return n; };
    add("line", { x1: P, y1: H, x2: W - P, y2: H, class: "axis" });
    hours.forEach((h, i) => {
      let y = H;
      bands.forEach((b, bi) => {
        const r = rows.find((x) => x.hour === h && x.band === b); if (!r) return;
        const hh = (r.qsos / max) * (H - 30); y -= hh;
        add("rect", { x: P + i * bw + 2, y, width: bw - 4, height: hh, fill: colors[bi % colors.length], rx: 2 }).append(Object.assign(document.createElementNS(ns, "title"), { textContent: `${h.slice(11)}h ${b}: ${r.qsos} QSOs, ${r.points} ${t("Punkte")}` }));
      });
      if (totals[i]) add("text", { x: P + i * bw + bw / 2, y: y - 3, class: "lbl", "text-anchor": "middle" }, totals[i]);
      if (hours.length <= 30 || i % 2 === 0) add("text", { x: P + i * bw + bw / 2, y: H + 13, class: "lbl", "text-anchor": "middle" }, h.slice(11) + "h");
    });
    bands.forEach((b, bi) => { add("rect", { x: P + bi * 90, y: 2, width: 10, height: 10, fill: colors[bi % colors.length] }); add("text", { x: P + bi * 90 + 14, y: 11, class: "lbl" }, b); });
    return svg;
  }
  $("#btn-bigscreen")?.addEventListener("click", () => { document.body.classList.toggle("bigscreen"); if (document.body.classList.contains("bigscreen")) document.documentElement.requestFullscreen?.().catch(() => {}); else document.exitFullscreen?.().catch(() => {}); });
  document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) document.body.classList.remove("bigscreen"); });

  // ------------------------------------------------------------ Verwaltung
  const BANDS = ["50MHz", "70MHz", "144MHz", "432MHz", "1296MHz", "2320MHz", "3400MHz", "5760MHz", "10368MHz", "24048MHz", "47088MHz", "76032MHz"];
  const INFO_FIELDS = [["section", t("Wertungsgruppe (Single/Multi …)")], ["exchange", t("Eigener DOK/OV bzw. Austausch (PExch)")], ["club", t("Club")], ["operators", t("Operatoren (MOpe1)")], ["site_address", t("Standort Adresse")], ["site_city", t("Standort PLZ Ort")],
    ["resp_name", t("Verantwortlicher Name")], ["resp_call", t("Verantwortlicher Call")], ["resp_address", t("Straße")], ["resp_zip", "PLZ"], ["resp_city", t("Ort")], ["resp_country", t("Land")], ["resp_phone", t("Telefon")], ["resp_email", t("E-Mail")],
    ["tx", t("Sender")], ["rx", t("Empfänger")], ["power", t("Leistung (W)")], ["antenna", t("Antenne")], ["antenna_height", t("Antennenhöhe über Grund (m)")], ["asl", t("Höhe über NN (m)")]];

  async function renderAdmin() {
    if (S.adminToken && !renderAdmin.checked) { renderAdmin.checked = true; await checkAuth(); }
    const loggedIn = !!S.adminToken;
    $("#btn-kst-raw")?.classList.toggle("hidden", !loggedIn);
    $("#admin-login").classList.toggle("hidden", loggedIn);
    $("#admin-root").classList.toggle("hidden", !loggedIn);
    if (!loggedIn) return;
    const tb = $("#admin-contests tbody"); tb.innerHTML = "";
    for (const c of S.contests) {
      tb.append(el("tr", {},
        el("td", { class: "name", title: c.name }, c.id === S.contestId ? el("b", {}, c.name) : c.name),
        el("td", { class: "muted small" }, (c.start_utc ? `${fmtDate(c.start_utc)} – ${fmtDate(c.end_utc)} · ` : "") + `${c.stations.length} ${t("Stationen")}${c.archived ? " · " + t("Archiv") : ""}`),
        el("td", { class: "actions" },
          el("button", { class: "ghost", onclick: () => { S.contestId = c.id; S.stationId = c.stations[0]?.id || null; save(); renderStationBar(); loadQsos(); renderScoreboard(); renderAdmin(); } }, t("wählen")), " ",
          el("button", { class: "ghost", onclick: () => contestDialog(c) }, "✎"), " ",
          el("button", { class: "ghost", title: c.archived ? t("aktivieren") : t("archivieren"), onclick: async () => { await api("PATCH", `/api/contests/${c.id}`, { archived: c.archived ? 0 : 1 }); } }, c.archived ? "▶" : "🗄"), " ",
          el("button", { class: "ghost danger", onclick: async () => { if (confirm(t("Contest „{name}“ mit allen Stationen und QSOs löschen?", c))) await api("DELETE", `/api/contests/${c.id}`); } }, "✕"))));
    }
    // globale Stationen
    try { S.templates = await GET("/api/templates"); } catch (_) { S.templates = []; }
    const tt = $("#admin-templates tbody"); tt.innerHTML = "";
    for (const s of S.templates) tt.append(el("tr", {},
      el("td", { class: "name", title: s.call }, el("b", {}, s.call)), el("td", {}, s.band), el("td", {}, s.locator), el("td", {}, s.mode),
      el("td", { class: "muted small" }, `${s.has_password ? "🔒" : t("offen")}${s.kst_user ? ` · KST ${s.kst_user}` : ""}`),
      el("td", { class: "actions" }, el("button", { class: "ghost", onclick: () => stationDialog(s, true) }, "✎"), " ",
        el("button", { class: "ghost danger", onclick: async () => { if (confirm(t("Globale Station {call} {band} löschen? (Logs in Contests bleiben erhalten)", s))) { await api("DELETE", `/api/templates/${s.id}`); renderAdmin(); } } }, "✕"))));
    if (!S.templates.length) tt.append(el("tr", {}, el("td", { class: "muted" }, t("Noch keine globale Station – mit „+ Station“ anlegen."))));
    const c = contest();
    // Export / Abgabe des gewählten Contests
    $("#admin-export-name").textContent = c ? `– ${c.name}` : "";
    const ex = $("#admin-export"); ex.innerHTML = "";
    let board = []; if (c) { try { board = await GET(`/api/contests/${c.id}/scoreboard`); } catch (_) { /* */ } }
    for (const s of c?.stations || []) ex.append(el("div", { class: "row" },
      el("b", { style: "min-width:160px" }, `${s.call} · ${s.band}`, el("div", { class: "muted small", style: "font-weight:400" }, (() => { const r = board.find((x) => x.id === s.id); return r ? `${r.qsos - r.dupes} QSOs${r.dupes ? ` (+${r.dupes} Dupes)` : ""} · ${(r.score ?? r.points ?? 0).toLocaleString("de")} ${t("Punkte")}` : ""; })())),
      el("button", { class: "primary small", onclick: () => runCheck({ station: s }) }, t("EDI (mit Prüfung)")),
      el("a", { class: "button ghost small", href: `/api/stations/${s.id}/export.adi`, download: 1 }, "ADIF"),
      el("a", { class: "button ghost small", href: `/api/stations/${s.id}/export.csv`, download: 1 }, "CSV"),
      el("a", { class: "button ghost small", href: `/api/stations/${s.id}/export.cbr?nick=${encodeURIComponent(S.nick)}`, download: 1, title: t("Cabrillo 3.0 – für Auswerter, die kein EDI nehmen") }, "Cabrillo")));
    if (c) ex.append(el("div", { class: "row" }, el("button", { class: "primary", onclick: () => contestZipDialog(c) }, t("Alle Bänder als EDI-ZIP")), el("span", { class: "muted small" }, t("nur Logs, die die Prüfung bestehen; Details in NICHT_EXPORTIERT.txt im ZIP"))));
    if (!c?.stations?.length) ex.append(el("div", { class: "muted small" }, t("Keine Stationen im gewählten Contest.")));
    const is = $("#imp-station"); is.innerHTML = "";
    S.contests.forEach((cc) => cc.stations.forEach((s) => is.append(el("option", { value: s.id }, `${cc.name} · ${s.call} ${s.band}`))));
    const inf = await GET("/api/info"); $("#cb-count").textContent = inf.callbook_count; $("#tile-url").value = inf.tile_url || ""; $("#tile-cache").checked = !!inf.tile_cache;
    if (!$("#tc-loc").value) $("#tc-loc").value = station()?.locator || S.templates?.[0]?.locator || ""; tilesStatus();
    try {
      const cfg = await GET("/api/settings"); $("#lookup-provider").value = cfg.lookup_provider;
      $$(".lookup-svc").forEach((r) => { const p = r.dataset.svc; r.querySelector(".lk-user").value = cfg[`lookup_user_${p}`] || ""; r.querySelector(".lk-pass").placeholder = cfg[`lookup_pass_${p}_set`] ? t("Passwort (gespeichert)") : t("Passwort"); });
      S.kstRooms = cfg.kst_rooms || {};
      $("#adsb-source").value = cfg.adsb_source || "adsb.fi"; $("#adsb-local").value = cfg.adsb_local_url || ""; $("#adsb-corridor").value = cfg.adsb_corridor_km ?? 12; $("#adsb-antenna").value = cfg.adsb_antenna_m ?? 15;
      $("#upd-auto").checked = cfg.update_check !== false; $("#upd-current").textContent = `v${S.info.version}`;
      if (S.update?.available) { $("#upd-result").textContent = t("Neue Version {v} verfügbar", { v: S.update.latest }); $("#btn-upd-apply").classList.toggle("hidden", !S.update.can_self_update); }
    } catch (_) { /* */ }
    renderBackups(); renderCallbook(); renderAudit(); fillPoll(); archAutoLoad();
  }
  $("#admin-login-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { S.adminToken = (await api("POST", "/api/admin/login", { password: $("#admin-pw").value })).token; save(); $("#admin-pw").value = ""; renderAdmin(); renderStationBar(); renderQsos(); toast(t("Als Admin angemeldet"), "ok"); } catch (err) { toast(err.message, "err"); }
  });
  $("#btn-backup")?.addEventListener("click", async () => {
    try { const r = await api("POST", "/api/backups"); toast(t("Gesichert: {name}", r), "ok"); renderBackups(); } catch (err) { toast(err.message, "err"); }
  });
  async function renderAudit() {
    const tb = $("#audit-table tbody"); tb.innerHTML = "";
    try {
      const rows = await GET(`/api/audit?limit=300&q=${encodeURIComponent($("#audit-search").value.trim())}`);
      for (const r of rows) tb.append(el("tr", { class: r.status >= 400 ? "audit-fail" : "" },
        el("td", { class: "muted small nowrap" }, `${fmtDate(r.ts_utc)} ${fmtTime(r.ts_utc)}`),
        el("td", { class: "nowrap" }, el("b", {}, r.nick || "?"), r.admin ? el("span", { class: "tag me", style: "margin-left:4px" }, "Admin") : null),
        el("td", {}, r.action, r.status >= 400 ? el("span", { class: "muted small" }, ` (${t("fehlgeschlagen")} ${r.status})`) : null),
        el("td", { class: "muted small audit-details", title: r.details }, r.details)));
      if (!rows.length) tb.append(el("tr", {}, el("td", { class: "muted" }, t("Keine Einträge."))));
    } catch (_) { /* */ }
  }
  let auditTimer; $("#audit-search")?.addEventListener("input", () => { clearTimeout(auditTimer); auditTimer = setTimeout(renderAudit, 200); });
  $("#btn-audit-refresh")?.addEventListener("click", renderAudit);
  $("#btn-audit-dl")?.addEventListener("click", async () => {
    try { const r = await fetch("/api/audit.txt", { headers: { "X-Admin-Token": S.adminToken } }); const blob = await r.blob(); const a = el("a", { href: URL.createObjectURL(blob), download: "contestlogger-protokoll.txt" }); document.body.append(a); a.click(); a.remove(); } catch (err) { toast(err.message, "err"); }
  });
  async function renderBackups() {
    const tb = $("#backup-list tbody"); tb.innerHTML = "";
    try {
      const r = await GET("/api/backups");
      $("#backup-info").textContent = t("Automatisch alle {min} Minuten (nur bei Änderungen) nach {dir}; beim Beenden zusätzlich. WAL + synchrones Schreiben: ein Stromausfall beschädigt die Datenbank nicht.", { min: r.interval_min, dir: r.dir });
      for (const b of r.backups) tb.append(el("tr", {}, el("td", {}, b.name), el("td", { class: "num muted small" }, `${Math.round(b.size / 1024)} KB`), el("td", { class: "muted small" }, `${fmtDate(b.ts_utc)} ${fmtTime(b.ts_utc)}`)));
      if (!r.backups.length) tb.append(el("tr", {}, el("td", { class: "muted" }, t("Noch keine Sicherung."))));
    } catch (_) { /* */ }
  }
  $("#btn-admin-logout")?.addEventListener("click", () => { S.adminToken = ""; save(); renderAdmin(); renderStationBar(); renderQsos(); });
  $("#admin-pw-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("POST", "/api/admin/password", { password: $("#admin-pw-new").value }); S.adminToken = (await api("POST", "/api/admin/login", { password: $("#admin-pw-new").value })).token; save(); $("#admin-pw-new").value = ""; toast(t("Admin-Passwort geändert"), "ok"); } catch (err) { toast(err.message, "err"); }
  });
  $("#btn-new-contest")?.addEventListener("click", () => contestDialog(null));
  $("#btn-new-template")?.addEventListener("click", () => stationDialog(null, true));
  $("#cb-list-form")?.addEventListener("submit", async (e) => {
    e.preventDefault(); const f = $("#cb-list-file").files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f); $("#cb-list-result").textContent = "…";
    try { const r = await api("POST", "/api/callbook/import_list", fd); $("#cb-list-result").textContent = t("{total} Einträge, {new} neu – jetzt {count} Rufzeichen", { total: r.total, new: r.new, count: r.callbook_count }); renderCallbook(); } catch (err) { $("#cb-list-result").textContent = err.message; }
  });
  $("#btn-cb-sync")?.addEventListener("click", async () => {
    const out = $("#cb-sync-result"); out.textContent = t("Lade aus dem Repo …");
    try { const r = await api("POST", "/api/callbook/sync_repo", {}); out.textContent = `${r.total} ${t("Einträge im Repo")}: ${r.new} ${t("neu")}, ${r.changed} ${t("Locator aktualisiert")} · ${t("Stationsdatenbank")}: ${r.callbook_count}`; toast(`${r.new} ${t("neue Rufzeichen übernommen")}`, "ok"); renderCallbook(); $("#cb-count").textContent = r.callbook_count; }
    catch (err) { out.textContent = err.message; toast(err.message, "err"); }
  });

  const toLocal = (ts) => (ts ? ts.slice(0, 16) : "");
  const fromLocal = (v) => (v ? v + ":00Z" : null);
  function contestDialog(c) {
    const box = modal(el("div", {}, el("h3", {}, c ? t("Contest bearbeiten") : t("Neuer Contest")),
      el("form", { id: "c-form", class: "stack" },
        lab(t("Name"), el("input", { id: "c-name", value: c?.name || "", required: 1, placeholder: t("z. B. DARC UKW-Contest Mai 2026") })),
        el("div", { class: "grid2" },
          lab(t("Beginn (UTC)"), el("input", { id: "c-start", type: "datetime-local", value: toLocal(c?.start_utc) })),
          lab(t("Ende (UTC)"), el("input", { id: "c-end", type: "datetime-local", value: toLocal(c?.end_utc) }))),
        lab(t("Notizen"), el("input", { id: "c-notes", value: c?.notes || "" })),
        el("div", { class: "grid2" },
          lab(t("Punkte je QSO"), el("select", { id: "c-pts" }, [["km", t("1 Punkt je km (IARU/DARC-UKW)")], ["fix1", t("1 Punkt je QSO")], ["fix2", t("2 Punkte je QSO")], ["fix3", t("3 Punkte je QSO")], ["fix5", t("5 Punkte je QSO")], ["fix10", t("10 Punkte je QSO")]]
            .map(([v, l]) => el("option", { value: v, selected: scoringOf(c).points + (scoringOf(c).points === "fix" ? scoringOf(c).fixed : "") === v ? 1 : null }, l)))),
          lab(t("Multiplikator"), el("select", { id: "c-mult" }, [["", t("keiner (Summe der Punkte)")], ["squares", t("× Großfelder")], ["doks", t("× DOKs/OVs (z. B. Köln-Aachen)")], ["squares_doks", t("× (Großfelder + DOKs)")]]
            .map(([v, l]) => el("option", { value: v, selected: scoringOf(c).mult === v ? 1 : null }, l))))),
        lab(t("Austausch (was geloggt wird)"), el("select", { id: "c-exch" }, [["serial", t("RST + laufende Nummer (Standard, IARU/DARC-UKW)")], ["dok", t("RST + DOK/OV (z. B. Köln-Aachen-Contest)")], ["serial_dok", t("RST + Nummer + DOK/OV")]]
          .map(([v, l]) => el("option", { value: v, selected: (c?.exchange || "serial") === v ? 1 : null }, l)))),
        c ? null : el("div", { class: "stack" }, el("span", { class: "muted small" }, t("Teilnehmende Stationen (aus den globalen Stationen):")),
          el("div", { class: "tpl-list" }, (S.templates || []).map((s) => el("label", { class: "check" }, el("input", { type: "checkbox", class: "c-tpl", value: s.id, checked: 1 }), `${s.call} · ${s.band} · ${s.locator}`)),
            (S.templates || []).length ? null : el("span", { class: "muted small" }, t("Keine globalen Stationen angelegt – Stationen können auch später aufgenommen werden.")))),
        el("div", { class: "row" }, el("button", { class: "primary" }, t("Speichern")), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Abbrechen")))),
      c ? el("div", { id: "c-stations", class: "c-stations" }) : null));
    if (c) { box.classList.add("wide"); renderContestStations(box, c.id); }
    box.querySelector("#c-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = { name: box.querySelector("#c-name").value, start_utc: fromLocal(box.querySelector("#c-start").value), end_utc: fromLocal(box.querySelector("#c-end").value), notes: box.querySelector("#c-notes").value,
        exchange: box.querySelector("#c-exch").value, scoring: box.querySelector("#c-pts").value + (box.querySelector("#c-mult").value ? "*" + box.querySelector("#c-mult").value : ""), template_ids: $$("#c-form .c-tpl:checked").map((x) => Number(x.value)) };
      try {
        const r = c ? await api("PATCH", `/api/contests/${c.id}`, body) : await api("POST", "/api/contests", body);
        if (!c) { S.contestId = r.id; save(); }
        closeModal(); toast(t("Contest gespeichert"), "ok");
      } catch (err) { toast(err.message, "err"); }
    });
  }

  // EDI-ZIP: erst die Prüfung aller Stationen zeigen, dann herunterladen (nur geprüfte oder – als Admin – alle)
  async function contestZipDialog(c) {
    let r; try { r = await GET(`/api/contests/${c.id}/check`); } catch (err) { return toast(err.message, "err"); }
    const list = el("div", { class: "check-list" });
    for (const s of r.stations) {
      list.append(el("div", { class: s.ok ? "ok" : "err", onclick: () => { closeModal(); runCheck({ station: c.stations.find((x) => x.id === s.station_id) || s }); } },
        el("b", {}, `${s.ok ? "✔" : "✖"} ${s.call} ${s.band}`), ` – ${s.qsos} QSOs, ${s.n_errors} ${t("Fehler")}, ${s.n_warnings} ${t("Hinweise")}`,
        s.n_errors ? el("div", { class: "muted small" }, s.errors.slice(0, 3).map((e) => `${e.serial ? "#" + pad3(e.serial) + " " + e.call + ": " : ""}${e.msg}`).join(" · ") + (s.n_errors > 3 ? " …" : "")) : null));
    }
    const dl = (force) => { const a = document.createElement("a"); a.href = `/api/contests/${c.id}/export.zip?nick=${encodeURIComponent(S.nick)}${force ? "&force=1" : ""}`; a.download = ""; if (force) { fetch(a.href, { headers: { "X-Admin-Token": S.adminToken } }).then((x) => x.blob()).then((bl) => { const u = URL.createObjectURL(bl); const b = document.createElement("a"); b.href = u; b.download = `${c.name.replace(/[\/ ]/g, "_")}.zip`; b.click(); }); } else a.click(); };
    const buttons = el("div", { class: "row", style: "margin-top:10px" });
    if (r.ok) buttons.append(el("button", { type: "button", class: "primary", onclick: () => { closeModal(); dl(false); } }, r.ok === r.total ? t("ZIP herunterladen") : t("ZIP mit den {n} geprüften Logs", { n: r.ok })));
    if (r.ok < r.total && S.adminToken) buttons.append(el("button", { type: "button", class: "ghost danger", onclick: () => { if (confirm(t("Auch Logs mit Fehlern exportieren? Der Auswerter wird diese QSOs wahrscheinlich streichen."))) { closeModal(); dl(true); } } }, t("Alle trotzdem exportieren (Admin)")));
    buttons.append(el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Schließen")));
    modal(el("div", {}, el("h3", {}, t("EDI-ZIP {name}: {ok} von {total} Logs bestehen die Prüfung", { name: c.name, ok: r.ok, total: r.total })),
      el("p", { class: "muted small" }, t("Klick auf eine Station öffnet ihre Prüfung. Logs mit Fehlern landen nicht im ZIP – dort steht dann eine Datei NICHT_EXPORTIERT.txt mit den Gründen.")), list, buttons));
  }
  // Stationen eines Contests im Contest-Dialog: Übersicht, aufnehmen (global/einmalig), bearbeiten, Nummer, löschen
  async function renderContestStations(box, cid, refetch = false) {
    if (refetch) { try { await loadContests(); } catch (_) { /* */ } try { S.templates = await GET("/api/templates"); } catch (_) { /* */ } }
    const wrap = box.querySelector("#c-stations"); if (!wrap) return;
    const c = S.contests.find((x) => x.id === cid); if (!c) return;
    wrap.innerHTML = "";
    const inContest = new Set(c.stations.map((s) => `${coreOf(s.call)}|${s.band}`));
    const free = (S.templates || []).filter((tp) => !inContest.has(`${coreOf(tp.call)}|${tp.band}`));
    const sel = el("select", { class: "small" }, free.map((tp) => el("option", { value: tp.id }, `${tp.call} · ${tp.band} · ${tp.locator}`)));
    wrap.append(el("div", { class: "card-head" }, el("h3", {}, `${t("Stationen in diesem Contest")} `, el("span", { class: "badge" }, c.stations.length)),
      el("div", { class: "row" }, free.length ? sel : el("span", { class: "muted small" }, t("alle globalen Stationen sind drin")),
        free.length ? el("button", { type: "button", class: "primary small", onclick: async () => { try { await api("POST", `/api/contests/${cid}/stations/from_template`, { template_id: Number(sel.value) }); toast(t("Station aufgenommen"), "ok"); renderContestStations(box, cid, true); } catch (err) { toast(err.message, "err"); } } }, "+ " + t("aufnehmen")) : null,
        el("button", { type: "button", class: "ghost small", title: t("Station nur für diesen Contest anlegen"), onclick: () => { S.contestId = cid; save(); stationDialog(null); } }, "+ " + t("einmalig")))));
    wrap.append(el("p", { class: "muted small" }, t("Jede Station hat ihr eigenes Log, eigene laufende Nummer und eigenen KST-Chat. Die Stations-ID (für CAT-Bridge und Operator-Fenster) steht in der Tabelle; Export unter „Export / Abgabe“.")));
    const tb = el("tbody");
    for (const s of c.stations) tb.append(el("tr", {},
      el("td", { class: "name", title: s.call }, el("b", {}, s.call), el("div", { class: "muted small" }, `ID ${s.id}`)), el("td", {}, s.band), el("td", {}, s.locator), el("td", {}, s.mode),
      el("td", { class: "muted small" }, `${t("Nr.")} ${pad3(s.serial_next)} · ${s.has_password ? "🔒" : t("offen")}${s.kst_user ? ` · KST ${s.kst_user}` : ""}`),
      el("td", { class: "actions" },
        el("button", { type: "button", class: "ghost", title: t("Station bearbeiten"), onclick: () => stationDialog(s) }, "✎"), " ",
        el("button", { type: "button", class: "ghost", title: t("Nächste Seriennummer setzen"), onclick: async () => { const v = prompt(t("Nächste Seriennummer:"), s.serial_next); if (v && /^\d+$/.test(v)) { await api("POST", `/api/stations/${s.id}/serial`, { start: Number(v) }); renderContestStations(box, cid, true); } } }, t("Nr.")), " ",
        el("button", { type: "button", class: "ghost danger", title: t("Station aus dem Contest entfernen (mit allen QSOs)"), onclick: async () => { if (confirm(t("Station {call} mit allen QSOs löschen?", s))) { await api("DELETE", `/api/stations/${s.id}`); renderContestStations(box, cid, true); } } }, "✕"))));
    if (!c.stations.length) tb.append(el("tr", {}, el("td", { class: "muted", colspan: 6 }, t("Noch keine Station – oben eine globale Station aufnehmen oder „+ einmalig“."))));
    wrap.append(el("div", { class: "table-wrap" }, el("table", { class: "compact fixed" }, tb)));
  }
  function stationDialog(s, isGlobal = false) {
    const info = s?.info || {};
    const prevInfo = !s ? ((isGlobal ? S.templates?.[0]?.info : contest()?.stations[0]?.info) || {}) : {};
    const box = modal(el("div", {}, el("h3", {}, s ? (isGlobal ? t("Globale Station {call} bearbeiten", s) : t("Station {call} bearbeiten", s)) : (isGlobal ? t("Neue globale Station") : t("Neue Station (nur dieser Contest)"))),
      el("form", { id: "s-form", class: "stack" },
        el("div", { class: "grid2" },
          lab(t("Rufzeichen"), el("input", { id: "s-call", value: s?.call || "", required: 1, placeholder: "DN2LH/P" })),
          lab(t("Locator"), el("input", { id: "s-loc", value: s?.locator || prevInfo.__loc || "", required: 1, placeholder: "JO31AA" })),
          lab(t("Band"), el("select", { id: "s-band" }, BANDS.map((b) => el("option", { value: b, selected: (s?.band || "144MHz") === b ? 1 : null }, b)))),
          lab(t("Modus"), el("select", { id: "s-mode" }, ["SSB", "CW", "FM", "MIXED"].map((m) => el("option", { value: m, selected: (s?.mode || "SSB") === m ? 1 : null }, m)))),
          lab(s ? t("Neues Passwort (leer = unverändert)") : t("Stations-Passwort"), el("input", { id: "s-pw", type: "text", placeholder: t("für Operatoren") })),
          isGlobal ? el("span") : lab(t("Start-Seriennummer"), el("input", { id: "s-serial", type: "number", min: 1, value: s?.serial_next || 1 }))),
        el("details", {}, el("summary", { class: "muted" }, t("Angaben für die EDI-Abgabe (Standort, Verantwortlicher, Technik)")),
          el("div", { class: "grid2" }, INFO_FIELDS.map(([k, l]) => lab(l, el("input", { id: `i-${k}`, value: info[k] ?? prevInfo[k] ?? "" }))))),
        el("details", { open: s?.kst_user ? 1 : null }, el("summary", { class: "muted" }, t("ON4KST-Chat dieser Station")),
          el("p", { class: "muted small" }, t("Eigene KST-Verbindung je Station. Nachrichten an den KST-Login oder das Stations-Call gelten immer als „an mich“ (Zusätze wie /P oder -2 werden ignoriert); weitere Rufzeichen Komma-getrennt eintragen.")),
          el("div", { class: "grid2" },
            lab(t("KST-Rufzeichen"), el("input", { id: "s-kuser", value: s?.kst_user || "", placeholder: "DN2LH", autocomplete: "off" })),
            lab(s?.kst_pass_set ? t("KST-Passwort (leer = unverändert)") : t("KST-Passwort"), el("input", { id: "s-kpass", type: "password", autocomplete: "new-password" })),
            lab(t("Raum"), el("select", { id: "s-kroom" }, Object.entries(S.kstRooms || { 2: "144/432 MHz" }).map(([n, name]) => el("option", { value: n, selected: Number(n) === (s?.kst_room || 2) ? 1 : null }, `${n} – ${name}`)))),
            lab(t("„An mich“-Rufzeichen"), el("input", { id: "s-kmy", value: s?.kst_my_calls || "", placeholder: t("weitere, z. B. DL0ABC") })),
            lab(t("beim Serverstart verbinden"), el("input", { id: "s-kauto", type: "checkbox", checked: s?.kst_autostart ? 1 : null }))),
          s && !isGlobal ? el("div", { class: "row" },
            el("button", { type: "button", class: "ghost", onclick: async () => { try { await api("POST", "/api/kst/start", { station_id: s.id }); toast(t("KST: verbinde …")); } catch (err) { toast(err.message, "err"); } } }, t("Verbinden")),
            el("button", { type: "button", class: "ghost", onclick: async () => { try { await api("POST", "/api/kst/stop", { station_id: s.id }); toast(t("KST getrennt")); } catch (err) { toast(err.message, "err"); } } }, t("Trennen")),
            el("button", { type: "button", class: "ghost small", title: t("Rohdaten der Verbindung (zur Fehlersuche)"), onclick: () => showKstRaw(s.id) }, t("Rohdaten"))) : null),
        el("div", { class: "row" }, el("button", { class: "primary" }, t("Speichern")), el("button", { type: "button", class: "ghost", "data-close": 1 }, t("Abbrechen"))))));
    box.querySelector("#s-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const g = (id) => box.querySelector(id).value.trim();
      const infoOut = {}; INFO_FIELDS.forEach(([k]) => { infoOut[k] = g(`#i-${k}`); });
      const body = { call: g("#s-call"), locator: g("#s-loc"), band: g("#s-band"), mode: g("#s-mode"), info: infoOut,
        kst_user: g("#s-kuser").toUpperCase(), kst_room: Number(g("#s-kroom")) || 2, kst_my_calls: g("#s-kmy").toUpperCase(), kst_autostart: box.querySelector("#s-kauto").checked ? 1 : 0 };
      if (!isGlobal) body.serial_next = Number(g("#s-serial"));
      if (box.querySelector("#s-kpass").value) body.kst_pass = box.querySelector("#s-kpass").value;
      if (g("#s-pw") || !s) body.password = g("#s-pw");
      try {
        if (isGlobal) { s ? await api("PATCH", `/api/templates/${s.id}`, body) : await api("POST", "/api/templates", body); closeModal(); toast(t("Globale Station gespeichert"), "ok"); renderAdmin(); return; }
        const r = s ? await api("PATCH", `/api/stations/${s.id}`, body) : await api("POST", `/api/contests/${S.contestId}/stations`, body);
        if (!s) { S.stationId = r.id; save(); }
        closeModal(); toast(t("Station gespeichert"), "ok");
      } catch (err) { toast(err.message, "err"); }
    });
  }

  $("#imp-target")?.addEventListener("change", (e) => $("#imp-station-wrap").classList.toggle("hidden", e.target.value !== "station"));
  $("#import-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData();
    const file = $("#imp-file").files[0]; if (!file) return;
    fd.append("file", file);
    const target = $("#imp-target").value;
    fd.append("target", target === "station" ? "qsos" : target);
    if (target === "station") fd.append("station_id", $("#imp-station").value);
    if ($("#imp-contest-name").value) fd.append("contest_name", $("#imp-contest-name").value);
    const out = $("#imp-result"); out.classList.remove("hidden"); out.textContent = t("Importiere …");
    try {
      const r = await api("POST", "/api/import", fd);
      out.textContent = `${t("Format")}: ${r.kind}\n${t("QSOs übernommen")}: ${r.qsos}\n${t("Call-Buch-Einträge")}: ${r.callbook}` + (r.station_id ? `\n${t("Neue Station #{id} angelegt", { id: r.station_id })}` : "") + (r.warnings.length ? `\n\n${t("Hinweise")}:\n${r.warnings.join("\n")}` : "");
      toast(t("Import abgeschlossen"), "ok");
      await loadContests(); renderAdmin();
    } catch (err) { out.textContent = "Fehler: " + err.message; toast(err.message, "err"); }
  });
  // Kennzahlen der Stationsdatenbank: gesamt und je Land (Deutschland zuerst), mit/ohne Locator und DOK
  async function renderCallbookStats() {
    const box = $("#cb-stats"); if (!box) return;
    let st; try { st = await GET("/api/callbook/stats"); } catch (_) { return; }
    const n = (v) => Number(v || 0).toLocaleString();
    const pct = (v, of) => (of ? ` (${Math.round((100 * v) / of)} %)` : "");
    box.innerHTML = "";
    box.append(el("div", { class: "cb-kpis" },
      ...[[t("Rufzeichen"), st.total, ""], [t("mit Locator"), st.locator, st.total], [t("ohne Locator"), st.no_loc, st.total],
        [t("mit DOK"), st.dok, st.total], [t("Deutschland ohne DOK"), st.de_no_dok, st.de_total],
        [t("Locator und DOK"), st.both, st.total], [t("ohne Locator und DOK"), st.none, st.total], [t("mit Name"), st.name, st.total]]
        .map(([label, v, of]) => el("div", { class: "cb-kpi" }, el("b", {}, n(v)), el("span", {}, label + pct(v, of))))));
    const rows = st.countries || [];
    const top = rows.slice(0, 12), rest = rows.slice(12);
    const cell = (v, of, cls = "") => el("td", { class: "num " + cls }, n(v), of ? el("span", { class: "muted small" }, pct(v, of)) : null);
    // DOKs gibt es nur in Deutschland – „ohne DOK“ ist nur dort aussagekräftig, sonst „–“
    const line = (c) => { const de = c.country === "Deutschland"; return el("tr", { class: de ? "cb-home" : "" }, el("td", {}, c.country === "?" ? t("unbekannt") : c.country),
      cell(c.total), cell(c.locator, c.total), cell(c.no_loc, c.total, c.no_loc ? "warn" : ""), cell(c.dok, c.total),
      de ? cell(c.no_dok, c.total, c.no_dok ? "warn" : "") : el("td", { class: "num muted" }, "–"),
      cell(c.both, c.total), cell(c.none, c.total, c.none ? "warn" : "")); };
    const table = el("table", { class: "compact cb-country" },
      el("thead", {}, el("tr", {}, ...[t("Land"), t("Stationen"), t("mit Locator"), t("ohne Locator"), t("mit DOK"), t("ohne DOK"), t("beides"), t("ohne beides")].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...top.map(line)));
    if (rest.length) {
      const sum = rest.reduce((a, c) => { for (const k of ["total", "locator", "no_loc", "dok", "no_dok", "both", "none"]) a[k] += c[k]; return a; }, { country: t("{n} weitere Länder", { n: rest.length }), total: 0, locator: 0, no_loc: 0, dok: 0, no_dok: 0, both: 0, none: 0 });
      table.tBodies[0].append(line(sum));
    }
    box.append(el("details", { class: "cb-country-wrap", open: localStorage.getItem("cl.cbStats") === "1" ? 1 : null, ontoggle: (e) => localStorage.setItem("cl.cbStats", e.target.open ? "1" : "0") },
      el("summary", {}, t("Nach Ländern")), el("div", { class: "table-wrap" }, table)));
  }
  // Stationsdatenbank aus HamQTH/QRZ.com auffüllen – läuft als Hintergrundjob auf dem Server, die Seite zeigt nur den Stand
  const Fill = { timer: null, running: false };
  async function fillPoll(again) {
    clearTimeout(Fill.timer);
    if (!$("#fill-card") || !S.adminToken || !S.info?.maintainer) return;  // nur im Betreuer-Modus
    let r; try { r = await GET("/api/callbook/fill"); } catch (_) { return; }
    const n = (v) => Number(v || 0).toLocaleString(), c = r.cfg, j = r.job || {};
    const anyOn = Object.values(r.services).some((x) => x.enabled);
    $$("#fill-form tr[data-svc]").forEach((row) => {
      const p = row.dataset.svc, sc = c[p], sv = r.services[p], js = j.services?.[p];
      if (!again) { row.querySelector(".fs-on").checked = sc.on; row.querySelector(".fs-par").value = sc.par; row.querySelector(".fs-pause").value = sc.pause; row.querySelector(".fs-daily").value = sc.daily; }
      row.classList.toggle("muted", !sv.enabled);
      const today = sc.daily ? t("heute {n} von {d} abgefragt", { n: n(r.used_today[p]), d: n(sc.daily) }) : t("heute {n} abgefragt", { n: n(r.used_today[p]) });
      row.querySelector(".fs-state").textContent = !sv.enabled ? t("keine Zugangsdaten")
        : js && (j.running || j.finished) ? [today, js.ms ? t("Antwort Ø {ms} ms", { ms: js.ms }) : "", t("24 h: BeamLog {n} Anfragen", { n: n(r.requests_24h?.[p]) }) + (js.count ? `, ${t("QRZ.com meldet {n}", { n: n(js.count) })}` : ""), js.errors ? `${js.errors} ${t("Fehler")}` : "",
          js.stopped && js.stopped !== "aus" ? (js.stopped.startsWith("gestoppt: ") ? `${t("gestoppt")}: ${js.stopped.slice(10)}` : t(js.stopped)) : (js.active ? "⟳" : "")].filter(Boolean).join(" · ")
        : today;
    });
    if (!again) { $("#fill-redo").value = c.redo_days; $("#fill-auto").checked = !!c.auto; }
    $("#fill-info").textContent = anyOn ? t("Noch offen: {n} Stationen", { n: n(r.open) }) + (r.split && !j.running ? ` (${t("{a} ohne Locator, {b} mit Locator, aber ohne DOK", { a: n(r.split.no_loc), b: n(r.split.dok_only) })})` : "")
      : t("Kein Dienst eingerichtet – erst unter Einstellungen → Externe Rufzeichen-Abfrage HamQTH und/oder QRZ.com eintragen.");
    $("#btn-fill-start").disabled = !anyOn || !!j.running;
    $("#btn-fill-cancel").classList.toggle("hidden", !j.running);
    $("#fill-status").textContent = j.running || j.finished
      ? (j.running ? `⟳ ${n(j.done)}/${n(j.total)} · ${n(j.rate)} ${t("je Minute")}${j.eta_min != null ? ` · ${t("noch etwa {m}", { m: j.eta_min >= 120 ? `${Math.round(j.eta_min / 60)} h` : `${j.eta_min} min` })}` : ""} · ${t("Puffer")} ${n(j.buffer)}`
        : `${t("Zuletzt")} ${fmtDate(j.finished)}${j.auto ? ` (${t("automatisch")})` : ""}: ${n(j.done)} ${t("abgefragt")}`) +
        " · " + t("{f} gefunden – {l} Locator, {d} DOK, {m} Namen ergänzt", { f: n(j.found), l: n(j.locator), d: n(j.dok), m: n(j.name) }) +
        (!j.running && j.stopped === "abgebrochen" ? ` · ${t("abgebrochen")}` : "")
      : "";
    if (Fill.running && !j.running) renderCallbook();
    Fill.running = !!j.running;
    if (j.running) Fill.timer = setTimeout(() => fillPoll(true), 2000);
  }
  $("#fill-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { redo_days: Number($("#fill-redo").value), auto: $("#fill-auto").checked };
    $$("#fill-form tr[data-svc]").forEach((row) => { body[row.dataset.svc] = { on: row.querySelector(".fs-on").checked, par: Number(row.querySelector(".fs-par").value), pause: Number(row.querySelector(".fs-pause").value), daily: Number(row.querySelector(".fs-daily").value) }; });
    try { await api("POST", "/api/callbook/fill/settings", body); toast(t("Gespeichert"), "ok"); fillPoll(); } catch (err) { toast(err.message, "err"); }
  });
  $("#btn-fill-start")?.addEventListener("click", async () => { try { await api("POST", "/api/callbook/fill/start", {}); fillPoll(true); } catch (err) { toast(err.message, "err"); } });
  $("#btn-fill-cancel")?.addEventListener("click", () => api("POST", "/api/callbook/fill/cancel", {}).then(() => fillPoll(true)).catch(() => {}));
  async function renderCallbook() {
    renderCallbookStats();
    const tb = $("#cb-table tbody"); tb.innerHTML = "";
    try {
      const r = await GET(`/api/callbook?q=${encodeURIComponent($("#cb-search").value.trim())}&limit=300`);
      $("#cb-count").textContent = r.total;
      for (const c of r.rows) tb.append(el("tr", {},
        el("td", {}, el("b", {}, c.call)), el("td", {}, c.locator, c.alt_locators ? el("span", { class: "muted small", title: t("weitere bekannte Standorte") }, ` (${c.alt_locators.split(",").join(", ")})`) : null), el("td", { class: "muted small" }, c.name || ""),
        el("td", { class: "small", title: "DOK / OV" }, c.dok || ""),
        el("td", { class: "muted small" }, c.last_seen ? fmtDate(c.last_seen) : ""),
        el("td", { class: "actions" }, el("button", { class: "ghost", onclick: () => { $("#cb-call").value = c.call; $("#cb-loc").value = c.locator; $("#cb-name").value = c.name || ""; $("#cb-dok").value = c.dok || ""; } }, "✎"), " ",
          el("button", { class: "ghost danger", onclick: async () => { if (confirm(t("{call} aus der Stationsdatenbank löschen?", c))) { await api("DELETE", `/api/callbook/${encodeURIComponent(c.call)}`); renderCallbook(); } } }, "✕"))));
      if (!r.rows.length) tb.append(el("tr", {}, el("td", { class: "muted" }, t("Keine Einträge."))));
    } catch (_) { /* */ }
  }
  let cbTimer; $("#cb-search")?.addEventListener("input", () => { clearTimeout(cbTimer); cbTimer = setTimeout(renderCallbook, 150); });
  $("#folder-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const files = Array.from($("#folder-files").files).filter((f) => /\.(mdb|txt|exp|edi|adi|adif|csv)$/i.test(f.name) && f.size < 50e6);
    if (!files.length) return toast(t("Keine passenden Dateien im Ordner"), "err");
    const fd = new FormData(); files.forEach((f) => fd.append("files", f, f.webkitRelativePath || f.name));
    const out = $("#folder-result"); out.classList.remove("hidden"); out.textContent = t("Importiere …") + ` (${files.length} ${t("Dateien")})`;
    try {
      const r = await api("POST", "/api/import/folder", fd);
      out.innerHTML = "";
      out.append(el("div", { class: "imp-sum" },
        `${r.files.length} ${t("Dateien importiert")} · ${r.contests} ${t("Contests angelegt")} · ${r.qsos} ${t("QSOs übernommen")}`, el("br"),
        `${t("Rufzeichen")}: ${r.calls_new} ${t("neu")}, ${r.calls_known} ${t("bereits bekannt")}`),
        el("details", {}, el("summary", {}, t("Details je Datei")),
          el("div", {}, r.files.map((f) => el("div", {}, `${f.file}: ${f.kind}, ${f.qsos} QSOs, ${f.imported} ${t("neu")}, ${t("Rufzeichen")} ${f.calls_new} ${t("neu")} / ${f.calls_known} ${t("bekannt")}${f.note ? " – " + f.note : ""}`)))),
        ...(r.skipped.length ? [el("details", {}, el("summary", {}, `${t("Hinweise")} (${r.skipped.length})`), el("div", {}, r.skipped.map((x) => el("div", {}, x))))] : []));
      toast(t("Import abgeschlossen"), "ok"); await loadContests(); renderAdmin();
    } catch (err) { out.textContent = t("Fehler: ") + err.message; toast(err.message, "err"); }
  });
  let resPairs = [];
  $("#results-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData();
    if ($("#res-file").files[0]) fd.append("file", $("#res-file").files[0]);
    fd.append("url", $("#res-url").value.trim()); fd.append("text", $("#res-text").value); fd.append("commit", "0");
    $("#res-summary").textContent = t("Importiere …");
    try {
      const r = await api("POST", "/api/import/results", fd);
      resPairs = r.pairs;
      const tb = $("#res-table tbody"); tb.innerHTML = "";
      for (const p of r.pairs) tb.append(el("tr", { class: p.status === "gleich" ? "muted" : "" },
        el("td", {}, el("input", { type: "checkbox", class: "res-sel", "data-call": p.call, checked: p.status !== "gleich" ? 1 : null })),
        el("td", {}, el("b", {}, p.call)), el("td", {}, p.locator), el("td", { class: "muted small" }, p.status === "neu" ? t("neu") : p.status === "gleich" ? t("bekannt") : `${t("bisher")} ${p.known}`)));
      $("#res-wrap").classList.toggle("hidden", !r.pairs.length); $("#res-actions").classList.toggle("hidden", !r.pairs.length);
      const nNew = r.pairs.filter((p) => p.status !== "gleich").length;
      $("#res-summary").textContent = `${r.count} ${t("Rufzeichen mit Locator gefunden")}, ${nNew} ${t("neu / geändert")}` + (r.warnings.length ? ` · ${r.warnings.length} ${t("Hinweise")}: ${r.warnings.slice(0, 3).join("; ")}` : "");
    } catch (err) { $("#res-summary").textContent = err.message; toast(err.message, "err"); }
  });
  $("#res-only-new")?.addEventListener("change", (e) => { $$(".res-sel").forEach((cb) => { const p = resPairs.find((x) => x.call === cb.dataset.call); cb.checked = e.target.checked ? p.status !== "gleich" : true; }); });
  $("#btn-res-commit")?.addEventListener("click", async () => {
    const sel = $$(".res-sel:checked").map((cb) => cb.dataset.call);
    if (!sel.length) return toast(t("Nichts ausgewählt"), "err");
    const fd = new FormData();
    if ($("#res-file").files[0]) fd.append("file", $("#res-file").files[0]);
    fd.append("url", $("#res-url").value.trim()); fd.append("text", $("#res-text").value); fd.append("commit", "1"); fd.append("selected", sel.join(","));
    try { const r = await api("POST", "/api/import/results", fd); toast(`${r.imported} ${t("Rufzeichen übernommen")}`, "ok"); $("#res-wrap").classList.add("hidden"); $("#res-actions").classList.add("hidden"); $("#res-summary").textContent = ""; renderCallbook(); } catch (err) { toast(err.message, "err"); }
  });
  $("#cb-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("POST", "/api/callbook", { call: $("#cb-call").value, locator: $("#cb-loc").value, name: $("#cb-name").value, dok: $("#cb-dok").value }); toast(t("Call gespeichert"), "ok"); $("#cb-call").value = $("#cb-loc").value = $("#cb-name").value = $("#cb-dok").value = ""; renderCallbook(); } catch (err) { toast(err.message, "err"); }
  });

  boot().catch((e) => toast(t("Start fehlgeschlagen: ") + e.message, "err"));
})();
