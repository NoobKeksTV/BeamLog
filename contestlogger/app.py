"""HTTP-/WebSocket-Server (FastAPI). Zentraler Speicher, Live-Updates und Chat
für alle im LAN angemeldeten Browser.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from . import __app_name__, __copyright__, __license__, __source_url__, __version__, env, adsb, audit, demo, exporters, geo, importers, kst, logcheck, lookup, prefixes, results_archive, tiles, updater
from .db import Database, normalize_dok, utcnow as utcnow_iso

STATIC = Path(__file__).parent / "static"
SEED = Path(__file__).parent / "seed" / "stationsdatenbank.csv"


def create_app(db_path: str | os.PathLike | None = None, backup_interval_min: float | None = None, public_url: str = "") -> FastAPI:
    db = Database(db_path or env("DB", "data/beamlog.db"))
    interval = backup_interval_min if backup_interval_min is not None else float(env("BACKUP_MIN", "15"))
    DEMO = demo.enabled()  # öffentliche Vorführ-Instanz: feste Zugangsdaten, Sperren, tägliches Zurücksetzen (demo.py)
    if DEMO:
        interval = 0  # Backups der Beispieldaten braucht niemand

    async def backup_loop():
        while True:
            await asyncio.sleep(interval * 60)
            try:
                # Nur sichern, wenn sich seit der letzten Sicherung etwas geändert hat
                changed = db.row("SELECT MAX(updated_at) AS t FROM qsos")
                last = db.get_setting("last_backup_change", "")
                if (changed or {}).get("t") != last:
                    await asyncio.to_thread(db.create_backup, "auto")
                    db.set_setting("last_backup_change", (changed or {}).get("t") or "")
            except Exception as e:  # noqa: BLE001
                print(f"Backup fehlgeschlagen: {e}")

    def seed_callbook() -> int:
        """Beim ersten Start: mitgelieferte Stationsdatenbank (aus den eigenen WinContest-Logs) laden."""
        if db.callbook_count() or db.get_setting("seeded") or not SEED.exists():
            return 0
        res = importers.parse_callbook_csv(SEED.read_text(encoding="utf-8"))
        rows = []
        for call, loc, _name in res.callbook:
            core = prefixes.core_call(call)
            when = res.seen.get(core, "")
            rows.append((call, loc, f"{when}T00:00:00Z" if when else "", res.doks.get(core, "")))
        n = db.seed_callbook_bulk(rows)
        db.set_setting("seeded", "1")
        return n

    def demo_reset() -> None:
        demo.reset(db, seed_callbook)
        rig.clear()
        print(f"Demo-Modus: Beispieldaten angelegt, nächstes Zurücksetzen {demo.next_reset():%d.%m.%Y %H:%M}.")

    async def demo_loop():
        while True:
            await asyncio.sleep(max(30.0, (demo.next_reset() - datetime.now().astimezone()).total_seconds()))
            for c in list(kst_state.values()):
                await c.stop()
            kst_state.clear()
            await asyncio.to_thread(demo_reset)
            await hub.broadcast({"type": "demo_reset"})

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if DEMO:
            await asyncio.to_thread(demo_reset)
        n = seed_callbook()
        if n:
            print(f"Stationsdatenbank: {n} Rufzeichen aus der mitgelieferten Startdatei geladen.")
        db.add_audit("Server gestartet", details=f"Version {__version__}", nick="Server")
        db.prune_audit()
        task = asyncio.create_task(backup_loop()) if interval > 0 else None
        update_task = asyncio.create_task(update_loop())
        demo_task = asyncio.create_task(demo_loop()) if DEMO else None
        bg_tasks = [] if DEMO else [asyncio.create_task(results_auto_loop()), asyncio.create_task(fill_auto_loop())]
        for st in db.rows("SELECT id FROM stations WHERE kst_autostart=1 AND kst_user<>'' AND kst_pass<>''"):
            try:
                await kst_start(st["id"])
            except HTTPException:
                pass
        yield
        db.add_audit("Server wird beendet", nick="Server")
        usage_save()
        for c in list(kst_state.values()):
            await c.stop()
        if task:
            task.cancel()
        update_task.cancel()
        for t in bg_tasks:
            t.cancel()
        if fill["task"]:
            fill["task"].cancel()
        if demo_task:
            demo_task.cancel()
        try:
            if not DEMO:
                db.create_backup("shutdown")
        except Exception:  # noqa: BLE001
            pass
        db.close()

    app = FastAPI(title=__app_name__, version=__version__, lifespan=lifespan)
    app.state.db = db
    hub = Hub()
    app.state.hub = hub
    rig: dict[int, dict] = {}  # station_id -> {"freq": "432.200", "mode": "USB", "ts": ...}
    # ------------------------------------------------------------ Updates (GitHub-Releases)
    update_state: dict[str, Any] = {"latest": None, "checked_at": 0.0, "error": "", "busy": False, "progress": ""}

    async def do_update_check(force: bool = False) -> dict:
        if db.get_setting("update_check", "1") == "0" and not force:
            return {"current": __version__, "available": False, "disabled": True}
        if not force and update_state["latest"] and time.time() - update_state["checked_at"] < 3600:
            return update_state["latest"]
        try:
            latest = await asyncio.to_thread(updater.check_latest, github_token())
            was = (update_state["latest"] or {}).get("version")
            update_state.update(latest=latest, checked_at=time.time(), error="")
            if latest["available"] and latest["version"] != was:
                await hub.broadcast({"type": "update_available", "version": latest["version"], "current": __version__})
            return latest
        except Exception as e:  # noqa: BLE001
            update_state.update(checked_at=time.time(), error=str(e))
            raise

    async def update_loop() -> None:
        await asyncio.sleep(20)
        while True:
            try:
                await do_update_check()
            except Exception:  # noqa: BLE001
                pass
            await asyncio.sleep(3600)

    kst_state: dict[int, kst.KstClient] = {}  # station_id -> Verbindung (eine je Station)
    app.state.kst_clients = kst_state

    def kst_event_for(station_id: int):
        async def kst_event(ev: dict) -> None:
            if ev.get("type") == "kst_users":
                for u in ev["users"]:
                    if u.get("locator"):
                        db.learn_call(u["call"], u["locator"], source="kst", name=u.get("name", ""))
            if ev.get("type") == "kst":
                m = ev["msg"]
                # Nach einem Neuverbinden schickt der KST-Server den letzten Verlauf erneut – schon bekannte
                # Nachrichten (gleiche Uhrzeit, Absender, Ziel, Text) nicht doppelt speichern und nicht erneut melden
                dup = db.row("SELECT 1 FROM kst_messages WHERE station_id=? AND time=? AND call=? AND to_call=? AND text=? AND id > (SELECT COALESCE(MAX(id),0) FROM kst_messages) - 400",
                             (station_id, m["time"], m["call"], m["to"], m["text"]))
                if not dup and m.get("replay"):
                    # wiederholter Verlauf nach (Neu-)Anmeldung: toleranter vergleichen (Uhrzeit + Absender + Text, Leerzeichen egal)
                    dup = db.row("SELECT 1 FROM kst_messages WHERE station_id=? AND time=? AND call=? AND REPLACE(text,' ','')=? AND id > (SELECT COALESCE(MAX(id),0) FROM kst_messages) - 1000",
                                 (station_id, m["time"], m["call"], m["text"].replace(" ", "")))
                if dup:
                    return
                m.pop("replay", None)
                with db.conn:
                    db.conn.execute("INSERT INTO kst_messages(ts_utc,time,call,name,to_call,text,own,to_me,station_id) VALUES(?,?,?,?,?,?,?,?,?)",
                                    (m["ts"], m["time"], m["call"], m["name"], m["to"], m["text"], int(m["own"]), int(m["to_me"]), station_id))
            if ev.get("type") != "kst_raw":
                await hub.broadcast({**ev, "station_id": station_id})
        return kst_event

    def kst_client(station_id: int | None) -> kst.KstClient | None:
        return kst_state.get(int(station_id or 0))

    def kst_my_calls(st: dict) -> list[str]:
        """Rufzeichen, bei denen eine KST-Nachricht als 'an mich' gilt: KST-Login, Stations-Call und die 'An mich'-Liste."""
        extra = [c for c in re.split(r"[\s,;]+", (st.get("kst_my_calls") or "").upper()) if c]
        return [c for c in [st.get("kst_user") or "", st.get("call") or "", *extra] if c]

    async def kst_start(station_id: int) -> dict:
        st = db.get_station(station_id, secrets=True)
        if not st:
            raise HTTPException(404, "Station nicht gefunden")
        user, pw = st.get("kst_user") or "", st.get("kst_pass") or ""
        if not (user and pw):
            raise HTTPException(400, "KST: Rufzeichen und Passwort bei der Station eintragen (Verwaltung → Station ✎)")
        c = kst_state.get(station_id)
        if c:
            await c.stop()
        c = kst.KstClient(user, pw, int(st.get("kst_room") or 2), kst_event_for(station_id), my_calls=kst_my_calls(st))
        kst_state[station_id] = c
        c.start()
        return c.status()

    async def kst_stop(station_id: int) -> None:
        c = kst_state.pop(station_id, None)
        if c:
            await c.stop()

    REPO_CALLBOOK_URL = "https://api.github.com/repos/NoobKeksTV/BeamLog/contents/contestlogger/seed/stationsdatenbank.csv?ref=main"

    def github_token() -> str:
        """Optionales GitHub-Token nur aus Umgebung/Config (BEAMLOG_GITHUB_TOKEN) – das Repo ist öffentlich, normalerweise leer."""
        return env("GITHUB_TOKEN")
    lookup_state: dict[str, lookup.Lookup] = {}
    lookup_cache: dict[str, float] = {}  # Call -> Zeitpunkt der letzten erfolglosen Abfrage
    SERVICES = ("hamqth", "qrz")
    # Zugangsdaten je Dienst (lookup_user_hamqth …); bis 1.0.2 gab es nur einen Satz für den gewählten Dienst
    _old = db.get_setting("lookup_provider", "none") or "none"
    if _old in SERVICES and db.get_setting("lookup_user", "") and not db.get_setting(f"lookup_user_{_old}", ""):
        db.set_setting(f"lookup_user_{_old}", db.get_setting("lookup_user", ""))
        db.set_setting(f"lookup_pass_{_old}", db.get_setting("lookup_pass", ""))

    # Jede Anfrage an HamQTH/QRZ.com mitzählen (Auffüllen, Loggen, Log-Prüfung, Test, Anmeldung, Wiederholungen) – stundenweise,
    # damit sich „letzte 24 h“ direkt mit dem Zähler von QRZ.com vergleichen lässt
    import threading as _thr
    usage_lock = _thr.Lock()
    try:
        usage: dict[str, dict[str, int]] = {p: dict(v) for p, v in json.loads(db.get_setting("lookup_usage", "") or "{}").items() if p in SERVICES}
    except (ValueError, AttributeError):
        usage = {}

    def usage_add(provider: str) -> None:
        hour = utcnow_iso()[:13]
        with usage_lock:
            h = usage.setdefault(provider, {})
            h[hour] = h.get(hour, 0) + 1

    def usage_24h() -> dict[str, int]:
        since = (datetime.now(timezone.utc) - timedelta(hours=23)).strftime("%Y-%m-%dT%H")
        with usage_lock:
            return {p: sum(n for hr, n in usage.get(p, {}).items() if hr >= since) for p in SERVICES}

    def usage_save() -> None:
        since = (datetime.now(timezone.utc) - timedelta(hours=48)).strftime("%Y-%m-%dT%H")
        with usage_lock:
            for p in usage:
                usage[p] = {hr: n for hr, n in usage[p].items() if hr >= since}
            data = json.dumps(usage)
        db.set_setting("lookup_usage", data)

    def service_client(provider: str) -> lookup.Lookup:
        """Abfrage-Client eines Dienstes (HamQTH oder QRZ.com) mit dessen Zugangsdaten – bleibt samt Session erhalten."""
        if provider not in SERVICES:
            return lookup.Lookup("none", "", "")
        if provider not in lookup_state:
            c = lookup.Lookup(provider, db.get_setting(f"lookup_user_{provider}", "") or "", db.get_setting(f"lookup_pass_{provider}", "") or "")
            c.on_request = lambda p=provider: usage_add(p)
            lookup_state[provider] = c
        return lookup_state[provider]

    def lookup_client() -> lookup.Lookup:
        """Dienst für das Nachschlagen beim Loggen und in der Log-Prüfung."""
        return service_client(db.get_setting("lookup_provider", "none") or "none")

    # ------------------------------------------------------------ Auth-Helfer
    def is_admin(token: str | None) -> bool:
        return bool(token) and token == db.sign("admin")

    def require_admin(x_admin_token: str | None = Header(default=None)) -> None:
        if not is_admin(x_admin_token):
            raise HTTPException(403, "Admin-Anmeldung erforderlich")

    def is_maintainer() -> bool:
        """Betreuer-Modus (MAINTAINER=1 in .env): Quellen-Importe für die zentrale Stationsdatenbank."""
        on = ("1", "true", "yes", "ja", "on")
        if DEMO:
            return False
        return env("MAINTAINER").strip().lower() in on or env("DEV").strip().lower() in on

    def require_maintainer(x_admin_token: str | None = Header(default=None)) -> None:
        if not is_admin(x_admin_token):
            raise HTTPException(403, "Admin-Anmeldung erforderlich")
        if not is_maintainer():
            raise HTTPException(403, "Nur im Betreuer-Modus (MAINTAINER=1 in .env). Normale Installationen holen die Liste über „Nach neuen suchen (Repo)“.")

    def require_station(sid: int, token: str | None, admin: str | None) -> dict:
        station = db.get_station(sid)
        if not station:
            raise HTTPException(404, "Station nicht gefunden")
        if is_admin(admin) or db.check_station_token(sid, token or ""):
            return station
        raise HTTPException(403, "Station ist nicht freigeschaltet")

    @app.post("/api/auth/check")
    def auth_check(body: dict | None = None, x_admin_token: str | None = Header(default=None)):
        """Gelten die im Browser gespeicherten Anmeldungen (Admin, Stationen) auf diesem Server noch? Nach einem Wechsel
        der Datenbank (z. B. neuer Programmordner) passen sie nicht mehr – die Oberfläche verwirft sie dann und fragt neu."""
        tokens = (body or {}).get("stations") or {}
        stations = {}
        for sid, token in (tokens.items() if isinstance(tokens, dict) else []):
            try:
                stations[str(int(sid))] = bool(db.get_station(int(sid))) and db.check_station_token(int(sid), str(token or ""))
            except (TypeError, ValueError):
                continue
        return {"admin": is_admin(x_admin_token), "admin_configured": db.admin_configured(), "stations": stations}

    def nick_of(x_nick: str | None) -> str:
        return (x_nick or "").strip()[:24]

    app.add_middleware(audit.AuditMiddleware, record=db.add_audit, is_admin=is_admin)
    if DEMO:
        app.add_middleware(demo.DemoGuard, protected=lambda: demo.protected_ids(db))

    @app.get("/api/audit", dependencies=[Depends(require_admin)])
    def audit_list(limit: int = 200, q: str = ""):
        return db.list_audit(min(int(limit), 2000), q.strip())

    @app.get("/api/audit.txt", dependencies=[Depends(require_admin)])
    def audit_txt(limit: int = 5000):
        lines = [f"{r['ts_utc']}  {r['nick'] or '?'}{' [Admin]' if r['admin'] else ''}  {r['action']}  {r['details']}  {'(' + str(r['status']) + ')' if r['status'] >= 400 else ''}".rstrip()
                 for r in reversed(db.list_audit(min(int(limit), 20000)))]
        return PlainTextResponse("\n".join(lines), headers={"Content-Disposition": "attachment; filename=beamlog-protokoll.txt"})

    # ------------------------------------------------------------ Allgemein
    @app.get("/api/info")
    def info():
        return {
            "app": __app_name__, "version": __version__, "copyright": __copyright__, "license": __license__, "source_url": __source_url__,
            "admin_configured": db.admin_configured(), "callbook_count": db.callbook_count(),
            "server_time": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "public_url": public_url or env("URL"),
            "tile_url": db.get_setting("tile_url", "") or "",
            "tile_cache": db.get_setting("tile_cache", "0") == "1",  # Kacheln über den Server (Offline-Cache) statt direkt vom Kachelserver
            "lookup_provider": db.get_setting("lookup_provider", "none") or "none",
            "mdbtools": True,  # MDB-Import rein in Python eingebaut
            "maintainer": is_maintainer(),
            # MAINTAINER/DEV gesetzt, aber in der Demo-Instanz gesperrt – die Oberfläche sagt das statt still nichts zu zeigen
            "maintainer_blocked": bool(DEMO) and any(env(k).strip().lower() in ("1", "true", "yes", "ja", "on") for k in ("MAINTAINER", "DEV")),
            "demo": demo.info() if DEMO else None,
        }

    @app.get("/api/qr.svg")
    def qr_svg(text: str = Query(..., max_length=500)):
        import qrcode
        import qrcode.image.svg
        img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=12, border=2)
        return Response(img.to_string(), media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=86400"})

    @app.post("/api/settings", dependencies=[Depends(require_admin)])
    def set_settings(body: dict):
        prov = str(body.get("lookup_provider") or db.get_setting("lookup_provider", "none") or "none")
        for k in ("lookup_user", "lookup_pass"):  # alte Form: Zugangsdaten des gewählten Dienstes
            if k in body and prov in SERVICES:
                body.setdefault(f"{k}_{prov}", body[k])
        for p in SERVICES:
            for k in (f"lookup_user_{p}", f"lookup_pass_{p}"):
                if k in body:
                    db.set_setting(k, str(body[k] or "").strip())
        for k in ("tile_url", "tile_cache", "lookup_provider", "kst_macros", "repo_url", "adsb_source", "adsb_local_url", "adsb_corridor_km", "adsb_antenna_m", "update_check"):
            if k in body:
                db.set_setting(k, json.dumps(body[k]) if k == "kst_macros" else str(body[k] or ""))
        lookup_state.clear()
        lookup_cache.clear()
        return {"ok": True}

    @app.get("/api/settings", dependencies=[Depends(require_admin)])
    def get_settings():
        return {"tile_url": db.get_setting("tile_url", ""), "lookup_provider": db.get_setting("lookup_provider", "none") or "none",
                **{f"lookup_user_{p}": db.get_setting(f"lookup_user_{p}", "") for p in SERVICES},
                **{f"lookup_pass_{p}_set": bool(db.get_setting(f"lookup_pass_{p}", "")) for p in SERVICES},
                "lookup_user": service_client(db.get_setting("lookup_provider", "none") or "none").user,
                "lookup_pass_set": bool(service_client(db.get_setting("lookup_provider", "none") or "none").password),
                "providers": lookup.PROVIDERS,
                "kst_rooms": kst.ROOMS, "repo_url": db.get_setting("repo_url", "") or REPO_CALLBOOK_URL,
                "adsb_source": db.get_setting("adsb_source", "adsb.fi") or "adsb.fi", "adsb_local_url": db.get_setting("adsb_local_url", "") or "",
                "adsb_corridor_km": float(db.get_setting("adsb_corridor_km", "12") or 12), "adsb_antenna_m": float(db.get_setting("adsb_antenna_m", "15") or 15),
                "update_check": db.get_setting("update_check", "1") != "0", "tile_cache": db.get_setting("tile_cache", "0") == "1"}

    # ------------------------------------------------------------ Karten-Kacheln (Offline-Cache)
    tile_cache = tiles.TileCache(db.path.parent / "tiles", db.get_setting("tile_url", "") or tiles.DEFAULT_URL)

    @app.get("/tiles/{z}/{x}/{y}.png")
    async def tile(z: int, x: int, y: int):
        """Kachel aus dem Server-Cache; fehlt sie, wird sie (bei Internet) nachgeladen und gespeichert."""
        tile_cache.url = db.get_setting("tile_url", "") or tiles.DEFAULT_URL
        try:
            data = await asyncio.to_thread(tile_cache.get, z, x, y)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(502, f"Kachel nicht verfügbar: {e}")
        if not data:
            raise HTTPException(404)
        return Response(data, media_type="image/png", headers={"Cache-Control": "public, max-age=604800"})

    @app.get("/api/tiles/status", dependencies=[Depends(require_admin)])
    def tiles_status():
        return tile_cache.stats()

    @app.post("/api/tiles/prefetch", dependencies=[Depends(require_admin)])
    def tiles_prefetch(body: dict):
        """Region vorab laden: Locator (Mitte), Radius km, Zoom von/bis – läuft im Hintergrund, Status über /api/tiles/status."""
        loc = str(body.get("locator") or "").upper()
        if not geo.is_valid_locator(loc):
            raise HTTPException(400, "Locator ungültig")
        lat, lon = geo.locator_to_latlon(loc)
        tile_cache.url = db.get_setting("tile_url", "") or tiles.DEFAULT_URL
        try:
            plan = tile_cache.plan(lat, lon, float(body.get("radius_km") or 300), int(body.get("zmin") or 4), int(body.get("zmax") or 9))
            tile_cache.prefetch(plan)
        except (ValueError, RuntimeError) as e:
            raise HTTPException(400, str(e))
        db.add_audit("Karten-Kacheln vorab geladen", details=f"{loc} ±{body.get('radius_km', 300)} km, Zoom {body.get('zmin', 4)}–{body.get('zmax', 9)}: {len(plan)} Kacheln", nick="Admin", admin=True)
        return {"total": len(plan)}

    @app.post("/api/tiles/stop", dependencies=[Depends(require_admin)])
    def tiles_stop():
        tile_cache.stop()
        return {"ok": True}

    @app.delete("/api/tiles", dependencies=[Depends(require_admin)])
    def tiles_clear():
        n = tile_cache.clear()
        db.add_audit("Kachelcache geleert", details=f"{n} Kacheln", nick="Admin", admin=True)
        return {"deleted": n}

    @app.post("/api/lookup/test", dependencies=[Depends(require_admin)])
    async def lookup_test(body: dict | None = None):
        p = (body or {}).get("provider")
        try:
            return {"ok": True, "msg": await asyncio.to_thread((service_client(p) if p else lookup_client()).test)}
        except lookup.LookupError_ as e:
            return {"ok": False, "msg": str(e)}

    @app.get("/api/lookup")
    async def lookup_call(call: str):
        """Rufzeichen nachschlagen: erst Stationsdatenbank, dann (wenn eingerichtet) HamQTH/QRZ."""
        core = prefixes.core_call(call)
        known = db.lookup_call(core)
        if known and known.get("locator"):
            alts = [a for a in (known.get("alt_locators") or "").split(",") if a and a != known["locator"]]
            return {"source": "local", **{k: known[k] for k in ("call", "locator", "name")}, "dok": known.get("dok") or "", "alt_locators": alts}
        client = lookup_client()
        if not client.enabled or not prefixes.is_plausible_call(core):
            return {"source": "none"}
        import time as _t
        if _t.time() - lookup_cache.get(core, 0) < 600:
            return {"source": "none"}
        try:
            res = await asyncio.to_thread(client.lookup, core)
        except lookup.LookupError_ as e:
            return {"source": "error", "error": str(e)}
        if not res:
            lookup_cache[core] = _t.time()
            return {"source": "none"}
        db.learn_call(core, res.get("locator", ""), source=res["source"], name=res.get("name", ""), dok=res.get("dok", ""))
        return {"call": core, **res}

    @app.post("/api/setup")
    def setup(body: dict):
        if db.admin_configured():
            raise HTTPException(409, "Admin-Passwort ist bereits gesetzt")
        pw = (body.get("password") or "").strip()
        if len(pw) < 4:
            raise HTTPException(400, "Passwort zu kurz (mind. 4 Zeichen)")
        db.set_admin_password(pw)
        return {"token": db.sign("admin")}

    @app.post("/api/admin/login")
    def admin_login(body: dict):
        if not db.check_admin(body.get("password") or ""):
            raise HTTPException(403, "Falsches Admin-Passwort")
        return {"token": db.sign("admin")}

    @app.post("/api/admin/password", dependencies=[Depends(require_admin)])
    def admin_password(body: dict):
        pw = (body.get("password") or "").strip()
        if len(pw) < 4:
            raise HTTPException(400, "Passwort zu kurz")
        db.set_admin_password(pw)
        return {"ok": True}

    # ------------------------------------------------------------ Contests
    @app.get("/api/contests")
    def contests():
        out = db.list_contests()
        for c in out:
            c["stations"] = db.list_stations(c["id"])
        return out

    @app.post("/api/contests", dependencies=[Depends(require_admin)])
    async def create_contest(body: dict):
        if not (body.get("name") or "").strip():
            raise HTTPException(400, "Name fehlt")
        cid = db.create_contest(body["name"], body.get("start_utc"), body.get("end_utc"), body.get("scoring", "km"), body.get("notes", ""), body.get("exchange") or "serial")
        for tid in body.get("template_ids") or []:  # teilnehmende globale Stationen
            try:
                sid = db.create_station_from_template(cid, int(tid))
            except ValueError:
                continue
            st = db.get_station(sid, secrets=True) or {}
            if st.get("kst_autostart") and st.get("kst_user") and st.get("kst_pass"):
                try:
                    await kst_start(sid)
                except HTTPException:
                    pass
        await hub.broadcast({"type": "update", "scope": "contests"})
        return db.get_contest(cid)

    # ------------------------------------------------------------ globale Stationen (Vorlagen)
    @app.get("/api/templates", dependencies=[Depends(require_admin)])
    def templates_list():
        return db.list_templates()

    @app.post("/api/templates", dependencies=[Depends(require_admin)])
    def template_create(body: dict):
        try:
            tid = db.create_template(body.get("call", ""), body.get("locator", ""), body.get("band", "144MHz"), body.get("mode", "SSB"), body.get("password", ""), body.get("info") or {},
                                     **{k: v for k, v in body.items() if k.startswith("kst_")})
        except ValueError as e:
            raise HTTPException(400, str(e))
        return db.get_template(tid)

    @app.patch("/api/templates/{tid}", dependencies=[Depends(require_admin)])
    def template_update(tid: int, body: dict):
        if not db.get_template(tid):
            raise HTTPException(404, "Globale Station nicht gefunden")
        try:
            db.update_template(tid, **body)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return db.get_template(tid)

    @app.delete("/api/templates/{tid}", dependencies=[Depends(require_admin)])
    def template_delete(tid: int):
        db.delete_template(tid)
        return {"ok": True}

    @app.post("/api/contests/{cid}/stations/from_template", dependencies=[Depends(require_admin)])
    async def station_from_template(cid: int, body: dict):
        if not db.get_contest(cid):
            raise HTTPException(404, "Contest nicht gefunden")
        try:
            sid = db.create_station_from_template(cid, int(body.get("template_id") or 0))
        except ValueError as e:
            raise HTTPException(400, str(e))
        await hub.broadcast({"type": "update", "scope": "contests"})
        return db.get_station(sid)

    @app.patch("/api/contests/{cid}", dependencies=[Depends(require_admin)])
    async def update_contest(cid: int, body: dict):
        old = db.get_contest(cid)
        if not old:
            raise HTTPException(404)
        db.update_contest(cid, **body)
        new = db.get_contest(cid)
        if new and new.get("scoring") != old.get("scoring"):
            await asyncio.to_thread(db.rescore_contest, cid)  # Punkte aller QSOs nach der neuen Wertung
            for s in db.list_stations(cid):
                await hub.broadcast({"type": "update", "scope": "qsos", "station_id": s["id"]})
        await hub.broadcast({"type": "update", "scope": "contests"})
        return new

    @app.delete("/api/contests/{cid}", dependencies=[Depends(require_admin)])
    async def delete_contest(cid: int):
        db.delete_contest(cid)
        await hub.broadcast({"type": "update", "scope": "contests"})
        return {"ok": True}

    @app.get("/api/contests/{cid}/scoreboard")
    def scoreboard(cid: int):
        rows = db.scoreboard(cid)
        for r in rows:
            r["rig"] = rig.get(r["id"])
        return rows

    @app.get("/api/contests/{cid}/stats")
    def contest_stats(cid: int):
        if not db.get_contest(cid):
            raise HTTPException(404)
        return db.contest_stats(cid)

    @app.get("/api/contests/{cid}/summary")
    def contest_summary(cid: int):
        if not db.get_contest(cid):
            raise HTTPException(404)
        return db.contest_summary(cid)

    @app.get("/api/backups", dependencies=[Depends(require_admin)])
    def backups():
        if DEMO:
            return {"dir": "", "interval_min": 0, "backups": [], "demo": True}
        return {"dir": str(db.backup_dir), "interval_min": interval, "backups": db.list_backups()[:60]}

    @app.post("/api/backups", dependencies=[Depends(require_admin)])
    async def backup_now():
        path = await asyncio.to_thread(db.create_backup, "manual")
        return {"name": path.name}

    @app.post("/api/stations/{sid}/rig")
    async def rig_update(sid: int, body: dict, x_station_token: str | None = Header(default=None), x_admin_token: str | None = Header(default=None)):
        """Von der CAT-Bridge (tools/cat_bridge.py) gemeldete Frequenz/Betriebsart."""
        require_station(sid, x_station_token, x_admin_token)
        freq = body.get("freq")
        entry = {"freq": f"{float(freq):.3f}" if freq not in (None, "") else "", "mode": str(body.get("mode") or ""),
                 "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        rig[sid] = entry
        await hub.broadcast({"type": "rig", "station_id": sid, **entry})
        return entry

    @app.get("/api/stations/{sid}/rig")
    def rig_get(sid: int):
        return rig.get(sid) or {}

    # ------------------------------------------------------------ Stationen
    @app.post("/api/contests/{cid}/stations", dependencies=[Depends(require_admin)])
    async def create_station(cid: int, body: dict):
        if not db.get_contest(cid):
            raise HTTPException(404, "Contest nicht gefunden")
        try:
            sid = db.create_station(cid, body.get("call", ""), body.get("locator", ""), body.get("band", "144MHz"),
                                    body.get("mode", "SSB"), body.get("password", ""), body.get("info") or {})
        except ValueError as e:
            raise HTTPException(400, str(e))
        kst_fields = {k: v for k, v in body.items() if k.startswith("kst_")}
        if kst_fields:
            db.update_station(sid, **kst_fields)
        await hub.broadcast({"type": "update", "scope": "contests"})
        return db.get_station(sid)

    @app.patch("/api/stations/{sid}")
    async def update_station(sid: int, body: dict, x_station_token: str | None = Header(default=None), x_admin_token: str | None = Header(default=None)):
        require_station(sid, x_station_token, x_admin_token)
        if not is_admin(x_admin_token):
            # Operator darf nur Stationsdaten (Antenne usw.) und Seriennummer ändern, nicht Call/Passwort
            body = {k: v for k, v in body.items() if k in ("info", "serial_next", "mode")}
        try:
            db.update_station(sid, **body)
        except ValueError as e:
            raise HTTPException(400, str(e))
        if any(k.startswith("kst_") for k in body) and kst_client(sid):
            await kst_stop(sid)
            try:
                await kst_start(sid)
            except HTTPException:
                pass
        await hub.broadcast({"type": "update", "scope": "contests"})
        await hub.broadcast({"type": "update", "scope": "qsos", "station_id": sid})
        return db.get_station(sid)

    @app.delete("/api/stations/{sid}", dependencies=[Depends(require_admin)])
    async def delete_station(sid: int):
        await kst_stop(sid)
        db.delete_station(sid)
        await hub.broadcast({"type": "update", "scope": "contests"})
        return {"ok": True}

    @app.post("/api/stations/{sid}/unlock")
    def unlock(sid: int, body: dict, x_admin_token: str | None = Header(default=None)):
        if not db.get_station(sid):
            raise HTTPException(404)
        if is_admin(x_admin_token) or db.check_station_password(sid, body.get("password") or ""):
            return {"token": db.station_token(sid)}
        raise HTTPException(403, "Falsches Stations-Passwort")

    @app.post("/api/stations/{sid}/serial")
    async def reset_serial(sid: int, body: dict, x_station_token: str | None = Header(default=None), x_admin_token: str | None = Header(default=None)):
        require_station(sid, x_station_token, x_admin_token)
        db.reset_serial(sid, int(body.get("start", 1)))
        await hub.broadcast({"type": "update", "scope": "contests"})
        return db.get_station(sid)

    @app.get("/api/stations/{sid}/stats")
    def stats(sid: int):
        if not db.get_station(sid):
            raise HTTPException(404)
        return db.station_stats(sid)

    # ------------------------------------------------------------ QSOs
    @app.get("/api/stations/{sid}/qsos")
    def qsos(sid: int, limit: int | None = Query(default=None), q: str = Query(default="")):
        if not db.get_station(sid):
            raise HTTPException(404)
        return db.list_qsos(sid, limit=limit, search=q)

    @app.post("/api/stations/{sid}/qsos")
    async def add_qso(sid: int, body: dict, x_station_token: str | None = Header(default=None),
                      x_admin_token: str | None = Header(default=None), x_nick: str | None = Header(default=None)):
        require_station(sid, x_station_token, x_admin_token)
        try:
            qso = db.add_qso(sid, body, logged_by=nick_of(x_nick))
        except ValueError as e:
            raise HTTPException(400, str(e))
        await hub.broadcast({"type": "update", "scope": "qsos", "station_id": sid, "qso": qso, "by": nick_of(x_nick)})
        return qso

    @app.patch("/api/qsos/{qid}")
    async def update_qso(qid: int, body: dict, x_station_token: str | None = Header(default=None), x_admin_token: str | None = Header(default=None)):
        old = db.get_qso(qid)
        if not old:
            raise HTTPException(404)
        require_station(old["station_id"], x_station_token, x_admin_token)
        try:
            qso = db.update_qso(qid, body)
        except ValueError as e:
            raise HTTPException(400, str(e))
        await hub.broadcast({"type": "update", "scope": "qsos", "station_id": old["station_id"]})
        return qso

    @app.delete("/api/qsos/{qid}")
    async def delete_qso(qid: int, x_station_token: str | None = Header(default=None), x_admin_token: str | None = Header(default=None)):
        old = db.get_qso(qid)
        if not old:
            raise HTTPException(404)
        require_station(old["station_id"], x_station_token, x_admin_token)
        db.delete_qso(qid)
        await hub.broadcast({"type": "update", "scope": "qsos", "station_id": old["station_id"]})
        return {"ok": True}

    # ------------------------------------------------------------ Call-Buch
    @app.get("/api/suggest")
    def suggest(q: str = "", station: int | None = None):
        return db.suggest(q, station_id=station)

    @app.get("/api/call")
    def call_lookup(call: str = ""):
        return db.lookup_call(call) or {}

    def fmt_day(ts: str) -> str:
        """2025-05-03… -> 03.05.2025"""
        d = (ts or "")[:10]
        return f"{d[8:10]}.{d[5:7]}.{d[0:4]}" if len(d) == 10 else d

    @app.get("/api/calc")
    def calc(my: str, loc: str, call: str = ""):
        from . import geo  # noqa: F401
        if not (geo.is_valid_locator(my) and geo.is_valid_locator(loc)):
            return {"valid": False}
        out = {"valid": True, "km": geo.distance_km_int(my, loc), "bearing": round(geo.bearing_deg(my, loc)) % 360, "warnings": []}
        if call:
            pl = prefixes.check_plausibility(call, loc)
            if not pl["ok"]:
                out["warnings"].append(pl["msg"])
            known = db.lookup_call(call)
            if known and known["locator"]:
                # Hauptlocator und alle bekannten weiteren Standorte zählen; ein 4-stelliger Eintrag passt zu jedem Feld darin
                locs = [known["locator"]] + [x for x in (known.get("alt_locators") or "").split(",") if x and x != known["locator"]]
                mine = geo.normalize_locator(loc)
                if not any(mine == k or mine.startswith(k) or k.startswith(mine) for k in locs if k):
                    when = f", zuletzt {fmt_day(known['last_seen'])}" if known.get("last_seen") else ""
                    out["warnings"].append(f"Stationsdatenbank kennt {prefixes.core_call(call)} mit {', '.join(locs)}{when}")
        return out

    @app.get("/api/callbook")
    def callbook_list(q: str = "", limit: int = 200):
        q = q.strip().upper()
        sql = "SELECT call, locator, name, last_seen, alt_locators, source, dok FROM callbook"
        params: list = []
        if q:
            sql += " WHERE call LIKE ? OR locator LIKE ? OR name LIKE ? OR dok=?"
            params = [f"%{q}%", f"{q}%", f"%{q}%", q]
        rows = db.rows(sql + " ORDER BY call LIMIT ?", params + [min(int(limit), 2000)])
        return {"total": db.callbook_count(), "rows": rows}

    @app.get("/api/callbook/stats")
    async def callbook_stats():
        """Kennzahlen der Stationsdatenbank (gesamt und je Land) für die Verwaltung."""
        return await asyncio.to_thread(db.callbook_stats)

    # ---- Stationsdatenbank aus HamQTH/QRZ.com auffüllen (nur Betreuer – die zentrale Liste kommt über das Repo zu allen):
    # alle Stationen ohne Locator bzw. (DL) ohne DOK abfragen – im
    # Hintergrund, beide Dienste gleichzeitig mit je mehreren parallelen Abfragen. Die Antworten landen in einem Puffer,
    # ein einzelner Schreiber übernimmt sie gesammelt (je bis zu 200 in einer Transaktion) in die Datenbank.
    SVC_DEFAULT = {"hamqth": {"on": True, "par": 2, "pause": 0.5, "daily": 0}, "qrz": {"on": True, "par": 4, "pause": 0.0, "daily": 0}}
    FILL_DEFAULT = {"auto": False, "redo_days": 180}
    FILL_PAR_MAX = 8
    fill: dict[str, Any] = {"job": None, "task": None, "open": 0}

    def fill_cfg() -> dict:
        try:
            raw = json.loads(db.get_setting("cb_fill", "") or "{}")
        except ValueError:
            raw = {}
        cfg = {**FILL_DEFAULT, **{k: raw[k] for k in FILL_DEFAULT if k in raw}}
        cfg["auto"] = bool(cfg["auto"])
        cfg["redo_days"] = min(max(int(cfg["redo_days"]), 1), 3650)
        for p in SERVICES:
            c = {**SVC_DEFAULT[p], **(raw.get(p) if isinstance(raw.get(p), dict) else {})}
            cfg[p] = {"on": bool(c["on"]), "par": min(max(int(c["par"]), 1), FILL_PAR_MAX),
                      "pause": min(max(float(c["pause"]), 0.0), 60.0), "daily": min(max(int(c["daily"]), 0), 10_000_000)}
        return cfg

    def fill_used() -> dict[str, int]:
        """Abfragen heute (UTC) je Dienst."""
        try:
            u = json.loads(db.get_setting("cb_fill_used", "") or "{}")
        except ValueError:
            u = {}
        return {p: int(u.get(p, 0)) for p in SERVICES} if u.get("day") == utcnow_iso()[:10] else {p: 0 for p in SERVICES}

    def fill_save_used(used: dict[str, int]) -> None:
        db.set_setting("cb_fill_used", json.dumps({"day": utcnow_iso()[:10], **used}))

    def fill_services(cfg: dict) -> list[str]:
        """Eingerichtete und eingeschaltete Dienste, deren Tageslimit noch nicht erreicht ist."""
        used = fill_used()
        return [p for p in SERVICES if cfg[p]["on"] and service_client(p).enabled and not (cfg[p]["daily"] and used[p] >= cfg[p]["daily"])]

    def fill_candidates(cfg: dict, services: list[str]) -> list[tuple[str, bool, bool]]:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=cfg["redo_days"])).strftime("%Y-%m-%dT%H:%M:%SZ")
        cands = db.callbook_fill_candidates(cutoff)
        if "hamqth" not in services:  # nur QRZ.com: liefert keinen DOK – Stationen, denen nur der DOK fehlt, bringen nichts
            cands = [c for c in cands if c[1]]
        return cands

    def fill_public(job: dict | None) -> dict:
        if not job:
            return {"running": False}
        out = {k: v for k, v in job.items() if k != "cancel" and not k.startswith("_")}
        el = max(1.0, (datetime.now(timezone.utc).timestamp() if job["running"] else job.get("_t1", 0)) - job["_t0"])
        out["rate"] = round(60 * job["done"] / el, 1)  # Abfragen je Minute
        out["eta_min"] = round((job["total"] - job["done"]) / max(job["done"] / el, 1e-9) / 60) if job["running"] and job["done"] else None
        return out

    async def start_fill(auto: bool = False) -> dict:
        """Nur im Betreuer-Modus (Endpunkte und automatischer Lauf prüfen das)."""
        if fill["job"] and fill["job"]["running"]:
            raise HTTPException(409, "Das Auffüllen läuft bereits")
        cfg = fill_cfg()
        configured = [p for p in SERVICES if cfg[p]["on"] and service_client(p).enabled]
        if not configured:
            raise HTTPException(400, "Erst unter Einstellungen → Externe Rufzeichen-Abfrage HamQTH und/oder QRZ.com eintragen (und hier einschalten)")
        services = fill_services(cfg)
        job: dict[str, Any] = {
            "running": True, "cancel": False, "auto": auto, "total": 0, "done": 0, "found": 0, "locator": 0, "dok": 0, "name": 0,
            "buffer": 0, "written": 0, "stopped": "", "started": utcnow_iso(), "finished": "", "_t0": datetime.now(timezone.utc).timestamp(),
            "services": {p: {"active": p in services, "par": cfg[p]["par"], "done": 0, "found": 0, "errors": 0, "last_error": "", "stopped": "" if p in services else ("Tageslimit erreicht – geht morgen weiter" if p in configured else "aus"), "ms": 0, "count": 0} for p in SERVICES}}
        fill["job"] = job
        used = fill_used()

        class Item:
            __slots__ = ("call", "need_loc", "need_dok", "tried", "res", "src")

            def __init__(self, call: str, need_loc: bool, need_dok: bool):
                self.call, self.need_loc, self.need_dok, self.tried, self.res, self.src = call, need_loc, need_dok, set(), {}, ""

        async def run():
            from collections import deque
            buf: asyncio.Queue = asyncio.Queue()
            try:
                cands = await asyncio.to_thread(fill_candidates, cfg, services)
                fill["open"] = len(cands)
                job["total"] = len(cands)
                if not services:
                    job["stopped"] = "Tageslimit erreicht – geht morgen weiter"
                    return
                shared: deque = deque()  # beide Dienste
                own: dict[str, deque] = {p: deque() for p in SERVICES}  # nur dieser Dienst (DOK -> HamQTH; Nachfrage beim anderen Dienst)
                for call, need_loc, need_dok in cands:
                    (own["hamqth"] if need_dok and "hamqth" in services else shared).append(Item(call, need_loc, need_dok))
                inflight = [0]

                def take(p: str):
                    for q in (own[p], shared):
                        if q:
                            return q.popleft()
                    return None

                def pending() -> bool:
                    return any(own[p] for p in services if job["services"][p]["active"]) or (bool(shared) and any(job["services"][p]["active"] for p in services))

                def requeue(p: str, it: Item) -> None:
                    """Eintrag zurücklegen (Fehler, Tageslimit): beim selben Dienst, solange er läuft; sonst wie bei stop_service."""
                    if job["services"][p]["active"]:
                        (own[p] if (it.need_dok and p == "hamqth") or it.tried else shared).appendleft(it)
                    elif it.tried:
                        buf.put_nowait((it.call, it.res, it.src or next(iter(it.tried))))
                    elif it.need_loc:
                        shared.appendleft(it)

                def stop_service(p: str, why: str) -> None:
                    """Dienst fällt aus (Limit, Fehler): seine eigenen Einträge gehen an den anderen Dienst bzw. – schon einmal
                    abgefragt – mit dem bisherigen Ergebnis in den Puffer."""
                    st = job["services"][p]
                    if not st["active"]:
                        return
                    st["active"], st["stopped"] = False, why
                    while own[p]:
                        it = own[p].popleft()
                        if it.tried:
                            buf.put_nowait((it.call, it.res, it.src or next(iter(it.tried))))
                        elif it.need_loc:
                            shared.append(it)

                def finish(it: Item) -> None:
                    """Fertig abgefragt: in den Puffer. Fehlt der Locator noch, fragt erst der andere Dienst nach."""
                    other = [o for o in services if o not in it.tried and job["services"][o]["active"]]
                    if it.need_loc and not it.res.get("locator") and other:
                        # vorn einreihen: Nachfragen sofort erledigen, statt hinter Zehntausenden zu warten – sonst gehen sie bei
                        # Abbruch/Neustart verloren und der erste Dienst wird beim nächsten Lauf ein zweites Mal gefragt
                        own[other[0]].appendleft(it)
                        return
                    buf.put_nowait((it.call, it.res, it.src or next(iter(it.tried))))
                    job["buffer"] = buf.qsize()

                async def worker(p: str) -> None:
                    st, sc, client = job["services"][p], cfg[p], service_client(p)
                    fails = 0
                    while not job["cancel"] and st["active"]:
                        it = take(p)
                        if it is None:
                            if inflight[0] == 0 and not pending():
                                return
                            await asyncio.sleep(0.3)  # andere Arbeiter können noch Nachfragen einreihen
                            continue
                        if sc["daily"] and used[p] >= sc["daily"]:
                            stop_service(p, "Tageslimit erreicht – geht morgen weiter")
                            requeue(p, it)
                            return
                        inflight[0] += 1
                        t0 = datetime.now(timezone.utc).timestamp()
                        try:
                            res = await asyncio.to_thread(client.lookup, it.call)
                        except lookup.LookupError_ as e:
                            fails += 1
                            st["errors"] += 1
                            st["last_error"] = str(e)[:200]
                            low = str(e).lower()
                            if fails >= 5 or any(w in low for w in ("limit", "exceed", "subscription", "denied", "banned", "refused", "password", "anmeldung", "login")):
                                stop_service(p, f"gestoppt: {str(e)[:160]}")
                            requeue(p, it)  # zurück – ein anderer Arbeiter bzw. der andere Dienst versucht es
                            if st["active"]:
                                await asyncio.sleep(min(60, 2 ** fails))  # Dienst hakt: kurz warten, dann weiter
                            continue
                        finally:
                            inflight[0] -= 1
                        fails = 0
                        used[p] += 1
                        st["done"] += 1
                        st["ms"] = round(0.8 * st["ms"] + 0.2 * 1000 * (datetime.now(timezone.utc).timestamp() - t0)) if st["ms"] else round(1000 * (datetime.now(timezone.utc).timestamp() - t0))
                        st["count"] = client.count
                        it.tried.add(p)
                        if res:
                            st["found"] += 1
                            it.src = it.src or p
                            for k in ("locator", "dok", "name"):
                                if res.get(k) and not it.res.get(k):
                                    it.res[k] = res[k]
                        finish(it)
                        if sc["pause"]:
                            await asyncio.sleep(sc["pause"])

                async def writer() -> None:
                    """Übernimmt den Puffer gesammelt: je bis zu 200 Ergebnisse oder alle 2 s in einer Transaktion."""
                    end = False
                    while not end:
                        batch = []
                        try:
                            x = await asyncio.wait_for(buf.get(), 2)
                            while True:
                                if x is None:
                                    end = True
                                    break
                                batch.append(x)
                                if len(batch) >= 200 or buf.empty():
                                    break
                                x = buf.get_nowait()
                        except asyncio.TimeoutError:
                            pass
                        if batch:
                            got = await asyncio.to_thread(db.fill_many, batch)
                            job["done"] += len(batch)
                            job["written"] += len(batch)
                            job["found"] += sum(1 for _, r, _ in batch if r)
                            for g in got:
                                for k in ("locator", "dok", "name"):
                                    job[k] += g[k]
                            await asyncio.to_thread(fill_save_used, dict(used))
                            await asyncio.to_thread(usage_save)
                        job["buffer"] = buf.qsize()

                wtask = asyncio.create_task(writer())
                try:
                    await asyncio.gather(*(worker(p) for p in services for _ in range(cfg[p]["par"])))
                finally:
                    # schon (bei einem Dienst) abgefragte, aber nicht fertige Einträge trotzdem speichern – nicht doppelt fragen
                    for q in (*own.values(), shared):
                        for it in q:
                            if it.tried:
                                buf.put_nowait((it.call, it.res, it.src or next(iter(it.tried))))
                    buf.put_nowait(None)
                    await wtask
                stops = [f"{lookup.PROVIDERS[p]}: {job['services'][p]['stopped']}" for p in services if job["services"][p]["stopped"]]
                if job["cancel"]:
                    job["stopped"] = "abgebrochen"
                elif stops:
                    job["stopped"] = " · ".join(stops)
            finally:
                job["running"] = False
                job["finished"] = utcnow_iso()
                job["_t1"] = datetime.now(timezone.utc).timestamp()
                for st in job["services"].values():
                    st["active"] = False
                if job["done"] or any(st["errors"] for st in job["services"].values()):
                    per = ", ".join(f"{lookup.PROVIDERS[p]} {job['services'][p]['done']}" for p in services)
                    db.add_audit("Stationsdatenbank online aufgefüllt" + (" (automatisch)" if auto else ""),
                                 details=f"{job['done']} abgefragt ({per}), {job['found']} gefunden, {job['locator']} Locator, {job['dok']} DOK, "
                                 f"{job['name']} Namen ergänzt" + (f" – {job['stopped']}" if job["stopped"] else ""), nick="Server" if auto else "Admin", admin=True)

        fill["task"] = asyncio.create_task(run())
        return fill_public(job)

    async def fill_auto_loop():
        await asyncio.sleep(300)
        while True:
            try:
                cfg = fill_cfg()
                if cfg["auto"] and is_maintainer() and not (fill["job"] and fill["job"]["running"]):
                    services = fill_services(cfg)
                    if services and await asyncio.to_thread(fill_candidates, cfg, services):
                        await start_fill(auto=True)
            except Exception as e:  # noqa: BLE001
                print(f"Automatisches Auffüllen der Stationsdatenbank: {e}")
            await asyncio.sleep(1800)

    @app.get("/api/callbook/fill", dependencies=[Depends(require_maintainer)])
    async def fill_status():
        cfg = fill_cfg()
        job = fill["job"]
        services = fill_services(cfg)
        if job and job["running"]:  # während des Laufs nicht jedes Mal die ganze Datenbank durchsehen
            n_open = max(0, job["total"] - job["done"])
        else:
            cands = await asyncio.to_thread(fill_candidates, cfg, services or ["hamqth"])
            n_open = fill["open"] = len(cands)
            # Aufschlüsselung: fehlt der Locator (mit/ohne DOK) oder nur der DOK einer deutschen Station?
            fill["split"] = {"no_loc": sum(1 for c in cands if c[1]), "dok_only": sum(1 for c in cands if not c[1])}
        await asyncio.to_thread(usage_save)
        return {"cfg": cfg, "job": fill_public(job), "open": n_open, "split": fill.get("split"), "requests_24h": usage_24h(), "used_today": fill_used(), "par_max": FILL_PAR_MAX,
                "services": {p: {"name": lookup.PROVIDERS[p], "enabled": service_client(p).enabled} for p in SERVICES}}

    @app.post("/api/callbook/fill/start", dependencies=[Depends(require_maintainer)])
    async def fill_start():
        return await start_fill()

    @app.post("/api/callbook/fill/cancel", dependencies=[Depends(require_maintainer)])
    def fill_cancel():
        if fill["job"]:
            fill["job"]["cancel"] = True
        return {"ok": True}

    @app.post("/api/callbook/fill/settings", dependencies=[Depends(require_maintainer)])
    def fill_settings(body: dict):
        cfg = fill_cfg()
        try:
            for k, conv in (("auto", bool), ("redo_days", int)):
                if k in body:
                    cfg[k] = conv(body[k])
            for p in SERVICES:
                for k, conv in (("on", bool), ("par", int), ("pause", float), ("daily", int)):
                    if isinstance(body.get(p), dict) and k in body[p]:
                        cfg[p][k] = conv(body[p][k])
        except (TypeError, ValueError):
            raise HTTPException(400, "Ungültiger Wert")
        db.set_setting("cb_fill", json.dumps(cfg))
        cfg = fill_cfg()
        db.add_audit("Auffüllen der Stationsdatenbank eingestellt", details=json.dumps(cfg), nick="Admin", admin=True)
        return cfg

    @app.delete("/api/callbook/{call}", dependencies=[Depends(require_admin)])
    def callbook_delete(call: str):
        with db.conn:
            db.conn.execute("DELETE FROM callbook WHERE call=?", (call.upper(),))
        return {"ok": True}

    @app.post("/api/import/folder", dependencies=[Depends(require_admin)])
    async def import_folder(files: list[UploadFile] = File(...), x_nick: str | None = Header(default=None)):
        """Ganzer WinContest-Ordner (mehrere Dateien): jedes Log wird ein archivierter Contest, alle Calls ins Call-Buch."""
        report: dict[str, Any] = {"files": [], "contests": 0, "qsos": 0, "callbook": 0, "calls_new": 0, "calls_known": 0, "skipped": []}
        seen_logs: set[tuple[str, str]] = set()
        for up in sorted(files, key=lambda f: (0 if (f.filename or "").lower().endswith(".mdb") else 1, f.filename or "")):
            name = Path(up.filename or "datei").name
            if name.lower().rsplit(".", 1)[-1] not in ("mdb", "txt", "exp", "edi", "adi", "adif", "csv"):
                continue
            data = await up.read()
            try:
                res = importers.parse_file(name, data)
            except ValueError as e:
                report["skipped"].append(f"{name}: {e}")
                continue
            if not res.qsos and not res.callbook:
                continue
            entry = {"file": name, "kind": res.kind, "qsos": len(res.qsos), "imported": 0, "calls_new": 0, "calls_known": 0}
            for call, loc, nm in res.callbook:
                r = db.learn_call(call, loc, source="import", name=nm, dok=res.doks.get(prefixes.core_call(call), ""))
                entry["calls_new" if r == "new" else "calls_known"] += 1 if r else 0
            for q in res.qsos:
                r = db.learn_call(q.call, q.locator, source="import", when=q.ts_utc)
                entry["calls_new" if r == "new" else "calls_known"] += 1 if r else 0
            report["callbook"] += entry["calls_new"] + entry["calls_known"]
            report["calls_new"] += entry["calls_new"]
            report["calls_known"] += entry["calls_known"]
            report["files"].append(entry)
            if not res.qsos or not res.header.get("locator"):
                continue
            band = res.header.get("band") or res.qsos[0].band or "144MHz"
            first = min(q.ts_utc for q in res.qsos)
            key = (f"{prefixes.core_call(res.header.get('call', ''))}/{band}", first)
            if key in seen_logs:
                entry["note"] = "gleiches Log bereits aus anderer Datei übernommen"
                continue
            seen_logs.add(key)
            cname = res.header.get("name") or f"{Path(name).stem} ({band})"
            existing = next((c for c in db.list_contests() if c["name"] == cname), None)
            cid = existing["id"] if existing else db.create_contest(cname, first, max(q.ts_utc for q in res.qsos))
            if not existing:
                db.update_contest(cid, archived=1)
                report["contests"] += 1
            st = next((x for x in db.list_stations(cid) if x["band"] == band), None)
            sid = st["id"] if st else db.create_station(cid, res.header.get("call") or "IMPORT", res.header["locator"], band, "SSB", "")
            have = {(q["core_call"], q["ts_utc"]) for q in db.list_qsos(sid)}
            for q in sorted(res.qsos, key=lambda x: x.ts_utc):
                if (prefixes.core_call(q.call), q.ts_utc) in have:
                    continue
                d = q.__dict__.copy()
                d["band"] = d["band"] or band
                try:
                    db.add_qso(sid, d, logged_by=nick_of(x_nick) or "import")
                    entry["imported"] += 1
                    report["qsos"] += 1
                except ValueError as e:
                    report["skipped"].append(f"{name} {q.call}: {e}")
        await hub.broadcast({"type": "update", "scope": "contests"})
        return report

    @app.post("/api/import/results", dependencies=[Depends(require_maintainer)])
    async def import_results(file: UploadFile | None = File(None), text: str = Form(""), url: str = Form(""),
                             commit: int = Form(0), selected: str = Form("")):
        """Ergebnisliste (DARC/IARU/…) als Datei, Text oder URL: Vorschau (commit=0) oder Übernahme (commit=1)."""
        raw = b""
        name = ""
        if file is not None and file.filename:
            raw = await file.read()
            name = file.filename
        elif url.strip():
            import urllib.request
            try:
                req = urllib.request.Request(url.strip(), headers={"User-Agent": "Mozilla/5.0 BeamLog"})
                with urllib.request.urlopen(req, timeout=15) as r:  # noqa: S310
                    raw = r.read(20_000_000)
                    name = url
                    ctype = r.headers.get("Content-Type", "")
                    if "pdf" in ctype.lower():
                        name = url + ".pdf"
            except Exception as e:  # noqa: BLE001
                raise HTTPException(400, f"Abruf fehlgeschlagen: {e}")
        elif text.strip():
            raw = text.encode("utf-8")
        else:
            raise HTTPException(400, "Datei, Text oder URL angeben")
        try:
            content = importers.pdf_to_text(raw) if (name.lower().endswith(".pdf") or raw[:5] == b"%PDF-") else importers.html_to_text(raw)
            res = importers.parse_results_list(content)
        except ValueError as e:
            raise HTTPException(400, str(e))
        pairs = [{"call": c, "locator": loc, "dok": res.doks.get(prefixes.core_call(c), "")} for c, loc, _ in res.callbook]
        if not commit:
            known = {r["call"]: r["locator"] for r in db.rows("SELECT call, locator FROM callbook")}
            for pr in pairs:
                core = prefixes.core_call(pr["call"])
                pr["known"] = known.get(core, "")
                pr["status"] = "neu" if core not in known else ("gleich" if known[core] == pr["locator"] else "anders")
            return {"pairs": pairs, "warnings": res.warnings[:100], "count": len(pairs)}
        wanted = set(x.strip().upper() for x in selected.split(",") if x.strip()) if selected else None
        n = 0
        for pr in pairs:
            if wanted is not None and pr["call"] not in wanted:
                continue
            db.learn_call(pr["call"], pr["locator"], source="results", dok=pr.get("dok", ""))
            n += 1
        return {"imported": n}

    # ------------------------------------------------------------ ON4KST-Chat
    @app.get("/api/kst/status")
    def kst_status(station_id: int = 0):
        c = kst_client(station_id)
        st = db.get_station(station_id, secrets=True) or {}
        base = {"configured": bool(st.get("kst_user") and st.get("kst_pass")), "station_id": station_id,
                "macros": json.loads(db.get_setting("kst_macros", "") or "null") or kst_default_macros()}
        return {**base, **(c.status() if c else {"state": "aus", "error": "", "users": 0, "messages": 0, "user": st.get("kst_user", ""), "room": int(st.get("kst_room") or 2)})}

    def kst_default_macros() -> list[dict]:
        # Im KST-Reiter gehen die Texte an alle (ohne Adressierung); im DM-Reiter werden sie automatisch an den Kontakt gerichtet.
        return [{"label": "CQ", "text": "CQ {band} from {myloc} – who is QRV? pse call"},
                {"label": "QRV", "text": "QRV {band} SSB, loc {myloc}, listening"},
                {"label": "TNX", "text": "TNX QSO, 73!"},
                {"label": "NIL", "text": "sri, nil heard – try again later?"},
                {"label": "SKED", "text": "sked {band} in 5 min?"}]

    def body_station(body: dict) -> int:
        return int(body.get("station_id") or 0)

    @app.post("/api/kst/start", dependencies=[Depends(require_admin)])
    async def kst_start_ep(body: dict | None = None):
        return await kst_start(body_station(body or {}))

    @app.post("/api/kst/stop", dependencies=[Depends(require_admin)])
    async def kst_stop_ep(body: dict | None = None):
        await kst_stop(body_station(body or {}))
        return {"state": "aus"}

    @app.post("/api/kst/send")
    async def kst_send(body: dict, x_nick: str | None = Header(default=None)):
        c = kst_client(body_station(body))
        if not c or c.state != "verbunden":
            raise HTTPException(409, "Nicht mit dem KST-Chat verbunden")
        text = (body.get("text") or "").strip()[:300]
        if not text:
            raise HTTPException(400, "Leere Nachricht")
        if text.startswith("/") and not text.upper().startswith("/CQ "):
            await c.send_command(text)
        else:
            await c.send_text(text)
        return {"ok": True}

    @app.get("/api/kst/candidates")
    def kst_candidates(station_id: int, max_km: int = 300, include_away: int = 0):
        """KST-Nutzer im Umkreis, die mit dieser Station (Band) noch nicht gearbeitet wurden."""
        st = db.get_station(station_id)
        c = kst_client(station_id)
        if not st or not c:
            return []
        worked = {q["core_call"] for q in db.list_qsos(station_id)}
        # wer von dieser Station schon eine gerichtete Nachricht bekommen hat (Rundruf, DM, anderer Client), fällt raus
        messaged = {prefixes.core_call(r["to_call"]) for r in db.rows("SELECT DISTINCT to_call FROM kst_messages WHERE station_id=? AND own=1 AND to_call<>''", (station_id,))}
        st_full = db.get_station(station_id, secrets=True) or {}
        mine = {prefixes.core_call(st["call"]), prefixes.core_call(st_full.get("kst_user") or "")} | {prefixes.core_call(x) for x in kst_my_calls(st_full)}
        out = []
        for u in c.users.values():
            if not u.get("locator") or not geo.is_valid_locator(u["locator"]):
                continue
            if u.get("away") and not include_away:
                continue
            core = prefixes.core_call(u["call"])
            if core in worked or core in mine or core in messaged or core in kst.SYSTEM_SENDERS:
                continue
            km = geo.distance_km_int(st["locator"], u["locator"])
            if km > max_km:
                continue
            out.append({**u, "km": km, "bearing": round(geo.bearing_deg(st["locator"], u["locator"])) % 360})
        out.sort(key=lambda u: u["km"])
        return out

    @app.get("/api/kst/raw", dependencies=[Depends(require_admin)])
    def kst_raw(station_id: int = 0):
        """Rohzeilen der KST-Verbindung (letzte 500) – zur Fehlersuche."""
        c = kst_client(station_id)
        return {"lines": list(c.raw) if c else [], "state": c.state if c else "aus"}

    @app.get("/api/kst/rundruf_texts")
    def rundruf_texts_get():
        return json.loads(db.get_setting("rundruf_texts", "") or "[]")

    @app.post("/api/kst/rundruf_texts")
    def rundruf_texts_set(body: dict):
        """Eigene Rundruf-Texte, gemeinsam für alle Operatoren (kein Admin nötig)."""
        texts = [str(x).strip() for x in (body.get("texts") or []) if str(x).strip()][:30]
        db.set_setting("rundruf_texts", json.dumps(texts))
        return texts

    @app.post("/api/kst/broadcast")
    async def kst_broadcast(body: dict, x_nick: str | None = Header(default=None)):
        """Mehrere Nutzer nacheinander per /CQ anschreiben (Platzhalter je Empfänger, 2 s Abstand)."""
        c = kst_client(body_station(body))
        if not c or c.state != "verbunden":
            raise HTTPException(409, "Nicht mit dem KST-Chat verbunden")
        calls = [str(x).strip().upper() for x in (body.get("calls") or []) if str(x).strip()][:60]
        text = (body.get("text") or "").strip()
        if not calls or not text:
            raise HTTPException(400, "Empfänger und Text angeben")
        st = db.get_station(int(body.get("station_id") or 0)) or {}

        async def run():
            for i, call in enumerate(calls):
                u = c.users.get(call) or {}
                msg = text
                for k, v in {"call": call, "name": (u.get("name") or "").split(" ")[0], "loc": u.get("locator", ""), "mycall": st.get("call", ""),
                             "myloc": st.get("locator", ""), "band": (st.get("band") or "").replace("MHz", " MHz")}.items():
                    msg = msg.replace("{" + k + "}", v)
                if not msg.upper().startswith("/CQ "):
                    msg = f"/CQ {call} {msg}"
                try:
                    await c.send_text(msg)
                except RuntimeError:
                    break
                await hub.broadcast({"type": "kst_broadcast", "done": i + 1, "total": len(calls), "call": call, "station_id": body_station(body)})
                if i < len(calls) - 1:
                    await asyncio.sleep(2)
        asyncio.create_task(run())
        return {"queued": len(calls)}

    @app.post("/api/kst/refresh_users")
    async def kst_refresh_users(body: dict | None = None):
        c = kst_client(body_station(body or {}))
        if not c or c.state != "verbunden":
            raise HTTPException(409, "Nicht verbunden")
        await c.send_command("/SHOW USER")
        return {"ok": True}

    @app.get("/api/kst/messages")
    def kst_messages(station_id: int = 0, limit: int = 300):
        # letzte N Nachrichten plus alle DM-relevanten (eigene gerichtete und 'an mich'), damit Gespräche vollständig bleiben
        rows = db.rows("""SELECT * FROM kst_messages WHERE id IN (
                             SELECT id FROM (SELECT id FROM kst_messages WHERE station_id=? ORDER BY id DESC LIMIT ?)
                             UNION SELECT id FROM (SELECT id FROM kst_messages WHERE station_id=? AND ((own=1 AND to_call<>'') OR to_me=1) ORDER BY id DESC LIMIT 2000))
                          ORDER BY id DESC""", (station_id, min(int(limit), 2000), station_id))
        c = kst_client(station_id)
        users = c.users if c else {}
        out = []
        for r in reversed(rows):
            out.append({"ts": r["ts_utc"], "time": r["time"], "call": r["call"], "name": r["name"], "to": r["to_call"], "text": r["text"],
                        "own": bool(r["own"]), "to_me": bool(r["to_me"]), "locator": (users.get(r["call"]) or {}).get("locator", "")})
        return out

    @app.get("/api/kst/users")
    def kst_users(station_id: int = 0, my: str = ""):
        c = kst_client(station_id)
        out = []
        for u in (c.users.values() if c else []):
            d = dict(u)
            if my and geo.is_valid_locator(my) and u.get("locator"):
                d["km"] = geo.distance_km_int(my, u["locator"])
                d["bearing"] = round(geo.bearing_deg(my, u["locator"])) % 360
            out.append(d)
        out.sort(key=lambda u: u.get("km", 99999))
        return out

    # ------------------------------------------------------------ DARC-Contest-Hub
    @app.get("/api/darc/contests", dependencies=[Depends(require_maintainer)])
    async def darc_contests(year: int):
        import urllib.request
        url = importers.DARC_INDEX.format(year=year)
        try:
            def fetch():
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 BeamLog"})
                with urllib.request.urlopen(req, timeout=20) as r:  # noqa: S310
                    return r.read().decode("utf-8", "replace")
            text = await asyncio.to_thread(fetch)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, f"DARC-Contest-Hub nicht erreichbar: {e}")
        return importers.parse_darc_index(text, year)

    @app.post("/api/darc/import", dependencies=[Depends(require_maintainer)])
    async def darc_import(body: dict):
        """{'years': [2024, 2025]} oder {'csv_urls': [...]} – lädt die result.csv-Dateien und übernimmt Call+Locator."""
        import urllib.request
        urls: list[str] = list(body.get("csv_urls") or [])
        years = body.get("years") or []
        report: list[dict] = []

        def fetch(url: str) -> str:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 BeamLog"})
            with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310
                return r.read().decode("utf-8", "replace")

        for y in years:
            try:
                idx = importers.parse_darc_index(await asyncio.to_thread(fetch, importers.DARC_INDEX.format(year=int(y))), int(y))
                urls += [c["csv"] for c in idx]
            except Exception as e:  # noqa: BLE001
                report.append({"url": str(y), "error": str(e)})
        total = 0
        for url in urls:
            if not url.startswith(importers.DARC_BASE):
                report.append({"url": url, "error": "nur DARC-Contest-Hub-Adressen"})
                continue
            try:
                res = importers.parse_darc_csv(await asyncio.to_thread(fetch, url))
            except Exception as e:  # noqa: BLE001
                report.append({"url": url, "error": str(e)})
                continue
            for call, loc, _ in res.callbook:
                db.learn_call(call, loc, source="darc", dok=res.doks.get(call, ""))
            total += len(res.callbook)
            report.append({"url": url, "calls": len(res.callbook)})
        return {"total": total, "callbook_count": db.callbook_count(), "files": report}

    # ------------------------------------------------------------ Ergebnislisten-Archiv (DARC, IARU …) – Betreuer
    archive = {"entries": {}, "job": None}  # id -> Entry; laufender Import
    ARCHIVE_LISTS_PARALLEL = 6  # so viele Listen werden gleichzeitig geladen (verschiedene Quellen und Conteste)
    # Je Server höchstens 8 gleichzeitige Abrufe: gemessen schaffen DARC-Hub (~10 Seiten/s) und IARU-Robot (~6 Seiten/s) damit
    # ihr Maximum, bei 12 und mehr werden sie nicht schneller bzw. langsamer (überlastet) – mehr belastet nur die Veranstalter.
    # Laufen mehrere Listen desselben Servers, teilen sie sich diese Plätze der Reihe nach (FairSlots).
    ARCHIVE_PER_HOST = 8
    import threading as _threading
    host_slots: dict[str, results_archive.FairSlots] = {}
    host_lock = _threading.Lock()
    http_client: dict = {}

    def archive_client():
        """Ein gemeinsamer HTTP-Client mit wiederverwendeten Verbindungen (keep-alive) – spart je Seite den TLS-Aufbau (~0,4 s)."""
        import httpx
        with host_lock:
            if "c" not in http_client:
                http_client["c"] = httpx.Client(headers={"User-Agent": f"Mozilla/5.0 (compatible; BeamLog/{__version__}; +{__source_url__})"},
                                                timeout=60, follow_redirects=True,
                                                limits=httpx.Limits(max_connections=64, max_keepalive_connections=64))
            return http_client["c"]

    def archive_fetch(url: str) -> bytes:
        """Eine Seite laden – je Server höchstens ARCHIVE_PER_HOST gleichzeitig; bei kurzen Verbindungsabbrüchen bis zu zweimal neu."""
        import httpx
        host = httpx.URL(url).host.lower()
        with host_lock:
            slot = host_slots.setdefault(host, results_archive.FairSlots(ARCHIVE_PER_HOST))
        client = archive_client()
        for attempt in range(3):
            try:
                with slot:
                    r = client.get(url)
                if r.status_code >= 400:
                    raise RuntimeError(f"HTTP {r.status_code}: {url}")  # 404 & Co.: Wiederholen hilft nicht
                return r.content
            except httpx.TransportError:
                if attempt == 2:
                    raise
                time.sleep(1 + 2 * attempt)
        return b""

    page_cache: dict[str, results_archive.PageCache] = {}

    def archive_cache() -> results_archive.PageCache:
        """Zwischenspeicher der Einzel-Logs neben der Datenbank (data/archive_cache.db) – erst bei Bedarf angelegt."""
        with host_lock:
            if "c" not in page_cache:
                page_cache["c"] = results_archive.PageCache(db.path.parent / "archive_cache.db")
            return page_cache["c"]

    def archive_done() -> dict:
        try:
            return json.loads(db.get_setting("results_done", "") or "{}")
        except ValueError:
            return {}

    @app.get("/api/results/sources", dependencies=[Depends(require_maintainer)])
    def results_sources():
        return {"sources": [{"key": k, **v} for k, v in results_archive.SOURCES.items()], "done": archive_done()}

    @app.post("/api/results/list", dependencies=[Depends(require_maintainer)])
    async def results_list(body: dict):
        """Alle verfügbaren Listen einer Quelle aufzählen (lädt nur die Übersichtsseiten)."""
        source = body.get("source", "")
        try:
            entries = await asyncio.to_thread(results_archive.list_entries, archive_fetch, source, datetime.now(timezone.utc).year)
        except ValueError as e:
            raise HTTPException(400, str(e))
        except Exception as e:  # noqa: BLE001
            raise HTTPException(502, f"Quelle nicht erreichbar: {e}")
        archive["entries"].update({e.id: e for e in entries})
        done = archive_done()
        return {"source": source, "entries": [{**e.as_dict(), "done": done.get(e.id)} for e in entries]}

    @app.post("/api/results/import", dependencies=[Depends(require_maintainer)])
    async def results_import(body: dict):
        """Ausgewählte Listen im Hintergrund laden und übernehmen. without_locator: Stationen ohne Locator (KW) neu aufnehmen –
        sonst ergänzen KW-Listen nur den DOK bereits bekannter Stationen."""
        if archive["job"] and archive["job"]["running"]:
            raise HTTPException(409, "Es läuft bereits ein Import")
        ids = [i for i in body.get("ids") or [] if i in archive["entries"]]
        if not ids:
            raise HTTPException(400, "Keine Listen ausgewählt (vorher „Listen laden“)")
        return start_results_import(ids, bool(body.get("without_locator")))

    def start_results_import(ids: list[str], add_bare: bool, auto: bool = False) -> dict:
        """Import im Hintergrund starten (läuft auf dem Server weiter, auch ohne offene Seite). Laden und Einlesen laufen in
        Threads – der Server bleibt währenddessen bedienbar."""
        job = {"running": True, "cancel": False, "total": len(ids), "done": 0, "current": "", "active": [], "done_ids": [], "new": 0, "known": 0,
               "dok": 0, "skipped": 0, "rows": 0, "errors": [], "started": utcnow_iso(), "finished": "", "bare": add_bare, "auto": auto}
        archive["job"] = job
        active: dict[str, str] = {}  # id -> Anzeige (Name · Fortschritt) der gerade laufenden Listen
        learn_lock = _threading.Lock()  # immer nur eine Liste zugleich in die Datenbank (Zähler, „DOK ergänzt“)

        def show() -> None:
            job["active"] = list(active.values())
            job["current"] = " | ".join(job["active"])

        def learn(e, parsed) -> tuple[int, int]:
            """Ergebnis einer Liste übernehmen (im Thread). Jeder Eintrag ist eine eigene kurze Transaktion – andere Anfragen
            kommen dazwischen dran, statt bei großen Einzel-Log-Listen (100 000 Zeilen) zu warten."""
            when = f"{e.when}T00:00:00Z" if e.when else ""
            n = skipped = 0
            uniq = list(dict.fromkeys(parsed.rows))  # Einzel-Logs: dieselbe Station steht in Hunderten Logs
            with learn_lock, db.bulk():
                for k, (call, loc, dok) in enumerate(uniq):
                    if job["cancel"]:
                        break
                    core = prefixes.core_call(call)
                    before = db.row("SELECT dok FROM callbook WHERE call=?", (core,))
                    if not loc and not add_bare and before is None:
                        job["skipped"] += 1
                        skipped += 1
                        continue
                    r = db.learn_call(call, loc, source=e.source, when=when, dok=dok)
                    if r == "new":
                        job["new"] += 1
                    elif r == "known":
                        job["known"] += 1
                        if dok and before is not None and not before.get("dok"):
                            job["dok"] += 1
                    n += 1
                    if k % 2000 == 0 and len(uniq) > 5000:
                        active[e.id] = f"{e.label} · einlesen {k}/{len(uniq)}"
                        show()
            job["rows"] += len(parsed.rows)
            return n, skipped

        async def run():
            done = archive_done()
            queue = list(ids)

            async def worker():
                while queue and not job["cancel"]:
                    i = queue.pop(0)
                    e = archive["entries"][i]
                    active[i] = f"{e.label} · {'Teilnehmerliste laden …' if e.source.endswith('-logs') else 'laden …'}"
                    show()

                    def progress(n: int, total: int, i: str = i, label: str = e.label) -> bool:
                        active[i] = f"{label} · {n}/{total}"
                        show()
                        return not job["cancel"]
                    try:
                        parsed = await asyncio.to_thread(results_archive.parse_entry, archive_fetch, e, progress, archive_cache())
                    except results_archive.Cancelled:
                        active.pop(i, None)
                        break
                    except Exception as ex:  # noqa: BLE001
                        job["errors"].append({"id": i, "label": e.label, "error": str(ex)[:200]})
                        job["done"] += 1
                        active.pop(i, None)
                        show()
                        continue
                    n, skipped = await asyncio.to_thread(learn, e, parsed)
                    if job["cancel"]:
                        active.pop(i, None)
                        break
                    # mit den Importregeln merken: wer später „ohne Locator neu aufnehmen“ einschaltet, bekommt die Liste wieder angeboten –
                    # aber nur, wenn die Regel etwas ausgemacht hat (IARU-Listen haben immer Locatoren, da wurde nichts übersprungen)
                    done[i] = {"at": utcnow_iso()[:10], "n": n, "bare": add_bare or skipped == 0}
                    db.set_setting("results_done", json.dumps(done))
                    job["done"] += 1
                    job["done_ids"].append(i)
                    active.pop(i, None)
                    show()

            try:
                await asyncio.gather(*(worker() for _ in range(min(ARCHIVE_LISTS_PARALLEL, len(ids)))))
            finally:
                job["running"] = False
                active.clear()
                show()
                job["finished"] = utcnow_iso()
                db.add_audit("Ergebnislisten importiert" + (" (automatisch)" if auto else ""),
                             details=f"{job['done']}/{job['total']} Listen, {job['new']} neu, {job['known']} bekannt, "
                             f"{job['dok']} DOK ergänzt, {len(job['errors'])} Fehler", nick="Server" if auto else "Admin", admin=True)

        archive["task"] = asyncio.create_task(run())
        return {k: v for k, v in job.items() if k != "cancel"}

    # ---- automatischer Archiv-Import (Betreuer): täglich neue Listen suchen und übernehmen, ganz im Hintergrund
    AUTO_DEFAULT = {"on": False, "logs": False, "bare": False, "last": "", "last_result": ""}

    def results_auto_cfg() -> dict:
        try:
            return {**AUTO_DEFAULT, **json.loads(db.get_setting("results_auto", "") or "{}")}
        except ValueError:
            return dict(AUTO_DEFAULT)

    def archive_open(entries, done: dict, bare: bool) -> list[str]:
        """Listen, die mit diesen Regeln noch nicht übernommen wurden."""
        return [e.id for e in entries if e.id not in done or (bare and not done[e.id].get("bare"))]

    async def results_auto_run(force: bool = False) -> str:
        cfg = results_auto_cfg()
        if not (cfg["on"] or force) or not is_maintainer():
            return "aus"
        if archive["job"] and archive["job"]["running"]:
            return "es läuft bereits ein Import"
        if not force and cfg["last"] and cfg["last"] > (datetime.now(timezone.utc) - timedelta(hours=20)).strftime("%Y-%m-%dT%H:%M:%SZ"):
            return "heute schon gelaufen"
        done, ids, errors = archive_done(), [], []
        for key in results_archive.SOURCES:
            if key.endswith("-logs") and not cfg["logs"]:
                continue
            try:
                entries = await asyncio.to_thread(results_archive.list_entries, archive_fetch, key, datetime.now(timezone.utc).year)
            except Exception as e:  # noqa: BLE001 – eine nicht erreichbare Quelle hält die anderen nicht auf
                errors.append(f"{key}: {str(e)[:80]}")
                continue
            archive["entries"].update({e.id: e for e in entries})
            ids += archive_open(entries, done, cfg["bare"])
        cfg["last"] = utcnow_iso()
        cfg["last_result"] = (f"{len(ids)} neue Listen gestartet" if ids else "keine neuen Listen") + (f" · nicht erreichbar: {', '.join(errors)}" if errors else "")
        db.set_setting("results_auto", json.dumps(cfg))
        if ids:
            start_results_import(ids, cfg["bare"], auto=True)
        return cfg["last_result"]

    async def results_auto_loop():
        await asyncio.sleep(600)  # erst 10 min nach dem Start – der Server soll zuerst normal laufen
        while True:
            try:
                await results_auto_run()
            except Exception as e:  # noqa: BLE001
                print(f"Automatischer Archiv-Import: {e}")
            await asyncio.sleep(3 * 3600)  # alle 3 h prüfen, gelaufen wird höchstens einmal am Tag

    @app.get("/api/results/auto", dependencies=[Depends(require_maintainer)])
    def results_auto_get():
        return results_auto_cfg()

    @app.post("/api/results/auto", dependencies=[Depends(require_maintainer)])
    def results_auto_set(body: dict):
        cfg = results_auto_cfg()
        for k in ("on", "logs", "bare"):
            if k in body:
                cfg[k] = bool(body[k])
        db.set_setting("results_auto", json.dumps(cfg))
        db.add_audit("Automatischer Archiv-Import geändert", details=json.dumps({k: cfg[k] for k in ("on", "logs", "bare")}), nick="Admin", admin=True)
        return cfg

    @app.post("/api/results/auto/run", dependencies=[Depends(require_maintainer)])
    async def results_auto_now():
        return {"result": await results_auto_run(force=True)}

    @app.get("/api/results/job", dependencies=[Depends(require_maintainer)])
    def results_job():
        job = archive["job"]
        return ({k: v for k, v in job.items() if k != "cancel"} | {"callbook_count": db.callbook_count()}) if job else {"running": False}

    @app.post("/api/results/job/cancel", dependencies=[Depends(require_maintainer)])
    def results_cancel():
        if archive["job"]:
            archive["job"]["cancel"] = True
        return {"ok": True}

    @app.get("/api/callbook/export.csv")
    def callbook_export():
        rows = db.rows("SELECT * FROM callbook ORDER BY call")
        return PlainTextResponse(exporters.export_callbook_csv(rows), media_type="text/csv",
                                 headers={"Content-Disposition": "attachment; filename=callbook.csv"})

    @app.post("/api/callbook", dependencies=[Depends(require_admin)])
    def callbook_edit(body: dict):
        db.learn_call(body.get("call", ""), body.get("locator", ""), source="manual", name=body.get("name", ""), dok=body.get("dok", ""))
        if "dok" in body:  # leeres Feld löscht den DOK bewusst
            with db.conn:
                db.conn.execute("UPDATE callbook SET dok=? WHERE call=?", (normalize_dok(body.get("dok")), prefixes.core_call(body.get("call", ""))))
        return db.lookup_call(body.get("call", "")) or {}

    # ------------------------------------------------------------ Import
    @app.post("/api/import", dependencies=[Depends(require_admin)])
    async def do_import(file: UploadFile = File(...), target: str = Form("auto"),
                        station_id: int | None = Form(None), contest_id: int | None = Form(None),
                        contest_name: str = Form(""), x_nick: str | None = Header(default=None)):
        data = await file.read()
        try:
            res = importers.parse_file(file.filename or "import", data)
        except ValueError as e:
            raise HTTPException(400, str(e))
        report: dict[str, Any] = {"kind": res.kind, "warnings": res.warnings[:50], "qsos": 0, "callbook": 0}
        # Call-Listen und – immer – die Rufzeichen/Locator aus den QSOs ins Call-Buch
        for call, loc, name in res.callbook:
            db.learn_call(call, loc, source="import", name=name, dok=res.doks.get(prefixes.core_call(call), ""))
            report["callbook"] += 1
        if target == "callbook" or (target == "auto" and not res.qsos):
            for q in res.qsos:
                db.learn_call(q.call, q.locator, source="import", when=q.ts_utc)
                report["callbook"] += 1
            return report
        if not res.qsos:
            return report
        # QSOs in eine Station übernehmen
        sid = station_id
        if not sid:
            cid = contest_id
            if not cid:
                name = contest_name.strip() or res.header.get("name") or f"Import {Path(file.filename or '').stem}"
                dates = sorted(q.ts_utc for q in res.qsos)
                cid = db.create_contest(name, dates[0], dates[-1])
                report["contest_id"] = cid
            band = res.header.get("band") or res.qsos[0].band or "144MHz"
            if not res.header.get("locator"):
                raise HTTPException(400, "Datei enthält keinen eigenen Locator – bitte Zielstation auswählen")
            sid = db.create_station(cid, res.header.get("call") or "IMPORT", res.header["locator"], band, "SSB", "")
            report["station_id"] = sid
        station = db.get_station(sid)
        if not station:
            raise HTTPException(404, "Station nicht gefunden")
        existing = {(q["core_call"], q["ts_utc"]) for q in db.list_qsos(sid)}
        for q in sorted(res.qsos, key=lambda x: x.ts_utc):
            if (prefixes.core_call(q.call), q.ts_utc) in existing:
                continue
            try:
                d = q.__dict__.copy()
                d["band"] = d["band"] or station["band"]
                db.add_qso(sid, d, logged_by=nick_of(x_nick) or "import")
                report["qsos"] += 1
                report["callbook"] += 1
            except ValueError as e:
                report["warnings"].append(f"{q.call}: {e}")
        await hub.broadcast({"type": "update", "scope": "contests"})
        await hub.broadcast({"type": "update", "scope": "qsos", "station_id": sid})
        return report

    # ------------------------------------------------------------ Export
    @app.get("/api/stations/{sid}/check")
    async def check(sid: int, lookup_max: int = 150):
        station = db.get_station(sid)
        if not station:
            raise HTTPException(404)
        contest = db.get_contest(station["contest_id"]) or {"name": ""}
        qsos = db.list_qsos(sid)
        res = logcheck.check_station(contest, station, qsos)
        # Abgleich mit HamQTH/QRZ (falls eingerichtet): jedes Rufzeichen nur einmal nachschlagen, Ergebnis im Call-Buch merken
        client = lookup_client()
        checked = 0
        if client.enabled:
            seen: set[str] = set()
            for q in qsos:
                core = prefixes.core_call(q["call"])
                if not core or core in seen or q.get("dupe"):
                    continue
                seen.add(core)
                row = db.lookup_call(core) or {}
                if not row.get("ext_checked"):
                    if checked >= lookup_max:
                        res["warnings"].append({"qso_id": None, "serial": None, "call": None, "msg": f"Online-Abgleich: nur {lookup_max} Rufzeichen je Durchlauf – Prüfung nochmal starten für den Rest"})
                        break
                    try:
                        r = await asyncio.to_thread(client.lookup, core)
                    except Exception as e:  # noqa: BLE001
                        res["warnings"].append({"qso_id": None, "serial": None, "call": None, "msg": f"Online-Abgleich nicht möglich: {e}"})
                        break
                    db.set_ext_lookup(core, r.get("locator", ""), r.get("source", client.provider) if r else client.provider)
                    row = db.lookup_call(core) or {}
                    checked += 1
                ext = (row.get("ext_locator") or "").upper()
                if ext and q["locator"] and ext[:4] != q["locator"].upper()[:4]:
                    res["warnings"].append({"qso_id": q["id"], "serial": q["serial_sent"], "call": q["call"], "field": "Locator", "logged": q["locator"].upper(), "expected": f"{lookup.PROVIDERS.get(row.get('ext_source'), 'Online-DB')}: {ext}", "ts": q["ts_utc"], "fix": {"locator": ext}, "msg": f"{lookup.PROVIDERS.get(row.get('ext_source'), 'Online-DB')} kennt {core} mit {ext} (Log: {q['locator']}) – Locator prüfen"})
                elif ext and q["locator"] and ext != q["locator"].upper() and len(q["locator"]) >= 6 and len(ext) >= 6:
                    res["warnings"].append({"qso_id": q["id"], "serial": q["serial_sent"], "call": q["call"], "field": "Locator (fein)", "logged": q["locator"].upper(), "expected": f"{lookup.PROVIDERS.get(row.get('ext_source'), 'Online-DB')}: {ext}", "ts": q["ts_utc"], "fix": {"locator": ext}, "msg": f"{lookup.PROVIDERS.get(row.get('ext_source'), 'Online-DB')}: {core} mit {ext} eingetragen (Log: {q['locator']}) – Portabelbetrieb?"})
            res["lookup"] = {"provider": client.provider, "checked_now": checked}
        else:
            res["lookup"] = {"provider": "none", "checked_now": 0}
        add_fixes(res, qsos)
        return res

    def add_fixes(res: dict, qsos: list[dict]) -> None:
        """Korrekturvorschläge aus der Stationsdatenbank (Locator, DOK), wo ein Befund keinen eigenen hat.
        Die Oberfläche trägt den Vorschlag beim Öffnen des QSOs schon ein und hebt ihn hervor."""
        by_id = {q["id"]: q for q in qsos}
        for item in res["errors"] + res["warnings"]:
            q = by_id.get(item.get("qso_id"))
            if not q or item.get("fix"):
                continue
            field = item.get("field") or ""
            row = db.lookup_call(q["call"]) or {}
            if field in ("Locator", "Land"):
                cand = [c for c in [row.get("ext_locator"), row.get("locator"), *(row.get("alt_locators") or "").split(",")] if c]
                logged = (q.get("locator") or "").upper()
                if len(logged) == 4:  # nur 4-stellig geloggt: Vorschlag muss im selben Großfeld liegen
                    cand = [c for c in cand if c.strip().upper().startswith(logged)]
                for c in cand:
                    c = c.strip().upper()
                    if c and c != logged and geo.is_valid_locator(c) and len(c) >= 6 and prefixes.check_plausibility(q["call"], c).get("ok", True):
                        item["fix"] = {"locator": c}
                        break
            elif field == "DOK" and row.get("dok"):
                item["fix"] = {"exch_rcvd": row["dok"]}

    # ------------------------------------------------------------ Update-API
    @app.get("/api/update/status")
    def update_status():
        """Für alle Nutzer: läuft eine neue Version? (aus dem stündlichen Check, ohne Netzzugriff)"""
        latest = update_state["latest"] or {}
        return {"current": __version__, "latest": latest.get("version", ""), "available": bool(latest.get("available")), "html_url": latest.get("html_url", ""),
                "can_self_update": bool(latest.get("can_self_update")), "frozen": updater.is_frozen(), "platform": updater.platform_tag(),
                "busy": update_state["busy"], "progress": update_state["progress"], "error": update_state["error"], "checked_at": update_state["checked_at"]}

    @app.post("/api/update/check", dependencies=[Depends(require_admin)])
    async def update_check():
        try:
            latest = await do_update_check(force=True)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(502, f"Update-Prüfung fehlgeschlagen: {e}")
        return {**latest, "frozen": updater.is_frozen()}

    @app.post("/api/update/apply", dependencies=[Depends(require_admin)])
    async def update_apply(body: dict | None = None):
        """Neueste Version laden, einspielen und neu starten (nur portable Version)."""
        if update_state["busy"]:
            raise HTTPException(409, "Update läuft bereits")
        latest = update_state["latest"] or await do_update_check(force=True)
        if not latest.get("available") and not (body or {}).get("force"):
            raise HTTPException(400, "Keine neuere Version verfügbar")
        if not updater.is_frozen():
            raise HTTPException(400, "Quellcode-Installation: bitte mit „git pull“ und „pip install -r requirements.txt“ aktualisieren und den Dienst neu starten.")
        if not latest.get("asset"):
            raise HTTPException(400, f"Kein Paket für diese Plattform ({updater.platform_tag()}) im Release")
        update_state.update(busy=True, progress="lade …")

        def prog(done, total):
            update_state["progress"] = f"lade … {done // 1048576} / {total // 1048576} MB" if total else f"lade … {done // 1048576} MB"
        try:
            res = await asyncio.to_thread(updater.apply_update, latest["asset"], github_token(), prog)
        except Exception as e:  # noqa: BLE001
            update_state.update(busy=False, progress="", error=str(e))
            raise HTTPException(500, f"Update fehlgeschlagen: {e}")
        update_state["progress"] = "neu starten …"
        db.add_audit(f"Update auf {latest['version']} eingespielt", details=f"von {__version__}, Neustart ({res['restart']})", nick="Admin", admin=True)
        try:
            db.create_backup("update")
        except Exception:  # noqa: BLE001
            pass
        await hub.broadcast({"type": "restarting", "version": latest["version"]})
        asyncio.get_event_loop().call_later(1.0, lambda: asyncio.get_event_loop().run_in_executor(None, updater.restart_now, res["restart"], res.get("bat", "")))
        return {"ok": True, "version": latest["version"], "restart": res["restart"]}

    @app.get("/api/changelog")
    def changelog(since: str = ""):
        """Mitgeliefertes Änderungsprotokoll (für „Was ist neu“ und „News anzeigen“)."""
        entries = updater.changelog_since(since) if since else updater.load_changelog()
        entries = [e for e in entries if updater.parse_version(e["version"]) <= updater.parse_version(__version__)]  # nichts Unveröffentlichtes zeigen
        return {"current": __version__, "entries": entries[:30]}

    # ------------------------------------------------------------ Flugzeug-Scatter (ADS-B, wie AirScout)
    @app.get("/api/aircraft")
    async def aircraft(my: str, loc: str = "", dist: float = 0):
        """Flugzeuge um die eigene Station bzw. entlang des Pfads zum Partner-Locator, mit Scatter-Bewertung."""
        if not geo.is_valid_locator(my):
            raise HTTPException(400, "Eigener Locator ungültig")
        source = db.get_setting("adsb_source", "adsb.fi") or "adsb.fi"
        local_url = db.get_setting("adsb_local_url", "") or ""
        corridor = float(db.get_setting("adsb_corridor_km", "12") or 12)
        antenna = float(db.get_setting("adsb_antenna_m", "15") or 15)
        a = geo.locator_to_latlon(my)
        if loc and geo.is_valid_locator(loc):
            b = geo.locator_to_latlon(loc)
            center = adsb.point_along(a, b, 0.5)
            radius = max(dist or 0, adsb.dist_ll(a, b) / 2 + 60)
        else:
            center, radius = a, (dist or 150)
        try:
            planes = await asyncio.to_thread(adsb.fetch, source, center[0], center[1], min(radius, 460), local_url)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(502, f"ADS-B-Quelle nicht erreichbar ({'eigener Empfänger' if source == 'local' else 'adsb.fi'}): {e}")
        if loc and geo.is_valid_locator(loc):
            res = adsb.scatter(my, loc, planes, corridor_km=corridor, antenna_m=antenna)
        else:
            res = {"my": my, "other": "", "dist_km": 0, "corridor_km": corridor, "zone": None, "horizon_km": 0,
                   "planes": [{**p, "xt_km": None, "at_km": None, "d1_km": round(adsb.dist_ll(a, (p["lat"], p["lon"]))), "d2_km": None, "visible_both": False, "in_corridor": False, "eta_min": None} for p in planes if not p["ground"]][:120]}
        res["source"] = "adsb.fi" if source != "local" else "local"
        res["attribution"] = "Flugzeugdaten: adsb.fi (https://adsb.fi)" if source != "local" else "Flugzeugdaten: eigener ADS-B-Empfänger"
        return res

    # ------------------------------------------------------------ Stationsdatenbank aus dem Repo abgleichen
    @app.post("/api/callbook/sync_repo", dependencies=[Depends(require_admin)])
    async def callbook_sync_repo(body: dict | None = None):
        """Stationsdatenbank aus dem Repo (seed/stationsdatenbank.csv) holen und neue/geänderte Einträge übernehmen.
        Standard: GitHub-API (liefert mit Token auch aus privaten Repos); eine andere URL ist in den Einstellungen möglich."""
        import urllib.request
        url = (body or {}).get("url") or db.get_setting("repo_url", "") or REPO_CALLBOOK_URL
        token = github_token()
        headers = {"User-Agent": f"BeamLog/{__version__}", "Accept": "application/vnd.github.raw"}
        if token and "github" in url:
            headers["Authorization"] = f"Bearer {token}"
        try:
            text = await asyncio.to_thread(lambda: urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30).read().decode("utf-8", "replace"))
        except Exception as e:  # noqa: BLE001
            hint = " – privates Repo? Dann in der Verwaltung ein GitHub-Token (Lesezugriff auf das Repo) eintragen." if "404" in str(e) or "401" in str(e) else ""
            raise HTTPException(502, f"Repo nicht erreichbar: {e}{hint}")
        res = await asyncio.to_thread(importers.parse_callbook_csv, text)

        def apply() -> tuple[int, int, int]:
            """Im Thread: über 100 000 Einträge – der Server bleibt währenddessen bedienbar."""
            import re as _re
            new = known = changed = 0
            with db.bulk():
                for call, loc, name in res.callbook:
                    when = f"{name}T00:00:00Z" if _re.fullmatch(r"\d{4}-\d{2}-\d{2}", name) else ""
                    before = db.row("SELECT locator FROM callbook WHERE call=?", (prefixes.core_call(call),))
                    r = db.learn_call(call, loc, source="repo", name="" if when else name, when=when, dok=res.doks.get(call, ""))
                    if r == "new":
                        new += 1
                    elif r == "known":
                        known += 1
                        if before and loc and before.get("locator") != loc:
                            changed += 1
            return new, known, changed
        new, known, changed = await asyncio.to_thread(apply)
        db.add_audit("Stationsdatenbank aus dem Repo abgeglichen", details=f"{len(res.callbook)} Einträge, {new} neu, {changed} Locator geändert", nick="Admin", admin=True)
        return {"total": len(res.callbook), "new": new, "known": known, "changed": changed, "callbook_count": db.callbook_count(), "url": url}

    @app.post("/api/callbook/import_list", dependencies=[Depends(require_maintainer)])
    async def callbook_import_list(file: UploadFile = File(...)):
        """Betreuer: Stationsliste eines anderen Nutzers (CSV-Export der Stationsdatenbank oder Repo-Format) in die zentrale Liste einpflegen."""
        text = (await file.read()).decode("utf-8-sig", "replace")
        res = await asyncio.to_thread(importers.parse_callbook_csv, text)

        def apply() -> tuple[int, int]:
            new = known = 0
            with db.bulk():
                for call, loc, name in res.callbook:
                    core = prefixes.core_call(call)
                    when = res.seen.get(core, "")
                    r = db.learn_call(call, loc, source="list", name=name, when=f"{when}T00:00:00Z" if when else "", dok=res.doks.get(core, ""))
                    if r == "new":
                        new += 1
                    elif r == "known":
                        known += 1
            return new, known
        new, known = await asyncio.to_thread(apply)
        db.add_audit("Stationsliste eingepflegt", details=f"{file.filename}: {len(res.callbook)} Einträge, {new} neu", nick="Admin", admin=True)
        return {"total": len(res.callbook), "new": new, "known": known, "warnings": res.warnings[:20], "callbook_count": db.callbook_count()}

    @app.get("/api/callbook/export_seed.csv")
    def callbook_export_seed():
        """Stationsdatenbank im Repo-Format (Call;Locator;Zuletzt;DOK) – zum Einchecken als contestlogger/seed/stationsdatenbank.csv."""
        rows = db.rows("SELECT call, locator, last_seen, dok FROM callbook WHERE locator<>'' ORDER BY call")
        lines = ["Call;Locator;Zuletzt;DOK"] + [f"{r['call']};{r['locator']};{(r['last_seen'] or '')[:10]};{r['dok'] or ''}" for r in rows]
        return PlainTextResponse("\n".join(lines) + "\n", media_type="text/csv", headers={"Content-Disposition": "attachment; filename=stationsdatenbank.csv"})

    @app.get("/api/contests/{cid}/check")
    async def check_contest(cid: int):
        """Log-Prüfung aller Stationen eines Contests – Grundlage für den EDI-ZIP-Dialog."""
        contest = db.get_contest(cid)
        if not contest:
            raise HTTPException(404)
        out = []
        for st in db.list_stations(cid):
            station = db.get_station(st["id"])
            res = await asyncio.to_thread(logcheck.check_station, contest, station, db.list_qsos(st["id"]))
            out.append({"station_id": st["id"], "call": station["call"], "band": station["band"], "qsos": res["qsos"], "ok": res["ok"],
                        "errors": res["errors"][:20], "n_errors": len(res["errors"]), "n_warnings": len(res["warnings"])})
        return {"stations": out, "ok": sum(1 for s in out if s["ok"]), "total": len(out)}

    @app.get("/api/contests/{cid}/export.zip")
    def export_contest_zip(cid: int, force: int = 0, nick: str = "", x_admin_token: str | None = Header(default=None)):
        """Alle Stationen/Bänder eines Contests als EDI-Dateien in einem ZIP – nur geprüfte Logs."""
        import io
        import zipfile
        contest = db.get_contest(cid)
        if not contest:
            raise HTTPException(404)
        buf = io.BytesIO()
        skipped = []
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for st in db.list_stations(cid):
                station = db.get_station(st["id"])
                qsos = db.list_qsos(st["id"])
                res = logcheck.check_station(contest, station, qsos)
                if res["errors"] and not (force and is_admin(x_admin_token)):
                    lines = [f"  - #{e['serial']:03d} {e['call']}: {e['msg']}" if e.get("serial") else f"  - {e['msg']}" for e in res["errors"][:30]]
                    skipped.append(f"{station['call']} {station['band']}: {len(res['errors'])} Fehler\n" + "\n".join(lines))
                    continue
                name = f"{station['call'].replace('/', '-')}_{station['band']}.edi"
                z.writestr(name, exporters.export_edi(contest, station, qsos).encode("latin-1", "replace"))
            if skipped:
                z.writestr("NICHT_EXPORTIERT.txt", ("Diese Logs haben die Log-Prüfung nicht bestanden und wurden nicht exportiert.\n"
                                                    "Fehler im Logger beheben (Verwaltung → Export / Abgabe → EDI (mit Prüfung)) oder als Admin „trotzdem exportieren“.\n\n" + "\n\n".join(skipped)).encode("utf-8"))
        fname = f"{contest['name']}".replace("/", "-").replace(" ", "_") + ".zip"
        db.add_audit(f"EDI-ZIP exportiert (Contest {cid})", details=f"{fname}; nicht exportiert: {len(skipped)}" + (" [erzwungen]" if force else ""), admin=is_admin(x_admin_token), nick=nick_of(nick))
        return Response(buf.getvalue(), media_type="application/zip", headers={"Content-Disposition": f"attachment; filename={fname}"})

    @app.get("/api/stations/{sid}/export.{fmt}")
    def export(sid: int, fmt: str, force: int = 0, nick: str = "", x_admin_token: str | None = Header(default=None)):
        station = db.get_station(sid)
        if not station:
            raise HTTPException(404)
        contest = db.get_contest(station["contest_id"]) or {"name": ""}
        qsos = db.list_qsos(sid)
        base = f"{station['call'].replace('/', '-')}_{station['band']}"
        if fmt == "edi":
            # Die Log-Prüfung ist Pflicht: mit Fehlern wird nur exportiert, wenn der Admin es erzwingt.
            res = logcheck.check_station(contest, station, qsos)
            if res["errors"] and not (force and is_admin(x_admin_token)):
                db.add_audit(f"EDI-Export abgelehnt (Station {sid})", details=f"{len(res['errors'])} Fehler in der Log-Prüfung", status=409)
                raise HTTPException(409, f"Log-Prüfung nicht bestanden: {len(res['errors'])} Fehler – bitte erst beheben")
            db.add_audit(f"EDI exportiert (Station {sid})", details=f"{base}.edi, {len(qsos)} QSOs" + (" [mit Fehlern erzwungen]" if res["errors"] else ""), admin=is_admin(x_admin_token), nick=nick_of(nick))
            return Response(exporters.export_edi(contest, station, qsos).encode("latin-1", "replace"),
                            media_type="text/plain", headers={"Content-Disposition": f"attachment; filename={base}.edi"})
        if fmt in ("adi", "adif"):
            return PlainTextResponse(exporters.export_adif(contest, station, qsos), headers={"Content-Disposition": f"attachment; filename={base}.adi"})
        if fmt == "csv":
            return PlainTextResponse(exporters.export_csv(contest, station, qsos), media_type="text/csv", headers={"Content-Disposition": f"attachment; filename={base}.csv"})
        if fmt in ("cbr", "log", "cabrillo"):
            db.add_audit(f"Cabrillo exportiert (Station {sid})", details=f"{base}.cbr, {len(qsos)} QSOs", admin=is_admin(x_admin_token), nick=nick_of(nick))
            return PlainTextResponse(exporters.export_cabrillo(contest, station, qsos), headers={"Content-Disposition": f"attachment; filename={base}.cbr"})
        raise HTTPException(404, "Unbekanntes Format")

    # ------------------------------------------------------------ Chat / WS
    @app.get("/api/stations/{sid}/opnote")
    def opnote_get(sid: int):
        return {"text": db.get_setting(f"opnote:{sid}", "") or ""}

    @app.get("/operator")
    def operator_page():
        """Operator-Fenster (zweiter Monitor): zeigt live die Eingabe des Loggers, Hinweise und die letzten QSOs."""
        return html_page("operator.html")

    @app.get("/api/chat")
    def chat_history(contest_id: int = 0):
        return db.recent_chat(contest_id)

    @app.get("/api/kst/seen")
    def kst_seen_get(station_id: int, x_nick: str | None = Header(default=None)):
        return db.get_kst_seen(station_id, nick_of(x_nick))

    @app.post("/api/kst/seen")
    def kst_seen_set(body: dict, x_nick: str | None = Header(default=None)):
        db.set_kst_seen(int(body.get("station_id") or 0), nick_of(x_nick), str(body.get("partner") or "").upper(), str(body.get("ts") or ""))
        return {"ok": True}

    @app.websocket("/ws")
    async def ws(socket: WebSocket, nick: str = Query(default="")):
        nick = nick.strip()[:24] or "Gast"
        await hub.connect(socket, nick)
        try:
            while True:
                raw = await socket.receive_text()
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if msg.get("type") == "chat" and (msg.get("text") or "").strip():
                    entry = db.add_chat(nick, msg["text"].strip(), int(msg.get("contest_id") or 0))
                    await hub.broadcast({"type": "chat", "msg": entry})
                elif msg.get("type") == "status":
                    hub.set_status(socket, msg.get("station_id"))
                    await hub.broadcast_presence()
                elif msg.get("type") == "typing" and msg.get("station_id"):
                    # Live-Eingabe des Loggers für das Operator-Fenster (nicht gespeichert)
                    await hub.broadcast({"type": "typing", "station_id": int(msg["station_id"]), "by": nick, "data": msg.get("data") or {}})
                elif msg.get("type") == "opnote" and msg.get("station_id"):
                    text = str(msg.get("text") or "").strip()[:300]
                    db.set_setting(f"opnote:{int(msg['station_id'])}", text)
                    await hub.broadcast({"type": "opnote", "station_id": int(msg["station_id"]), "text": text, "by": nick})
        except WebSocketDisconnect:
            pass
        finally:
            await hub.disconnect(socket)

    # ------------------------------------------------------------ Sprachen
    LANG_DIR = STATIC / "lang"
    user_lang_dir = Path(db.path).parent / "lang"  # eigene Übersetzungen neben der Datenbank

    def lang_files() -> dict[str, list[Path]]:
        out: dict[str, list[Path]] = {}
        for d in (LANG_DIR, user_lang_dir):
            if d.exists():
                for f in sorted(d.glob("*.json")):
                    if f.stem.isalpha() and len(f.stem) <= 5:
                        out.setdefault(f.stem.lower(), []).append(f)
        return out

    @app.get("/api/lang")
    def lang_list():
        langs = [{"code": "de", "name": "Deutsch"}]
        for code, files in lang_files().items():
            name = code
            for f in files:
                try:
                    name = json.loads(f.read_text(encoding="utf-8")).get("_name") or name
                except (OSError, json.JSONDecodeError):
                    continue
            langs.append({"code": code, "name": name})
        return langs

    @app.get("/api/lang/template.json")
    def lang_template():
        base = json.loads((LANG_DIR / "en.json").read_text(encoding="utf-8"))
        tpl = {"_name": "Name der Sprache / language name"}
        tpl.update({k: "" for k in base if not k.startswith("_")})
        return Response(json.dumps(tpl, ensure_ascii=False, indent=1), media_type="application/json",
                        headers={"Content-Disposition": "attachment; filename=xx.json"})

    @app.get("/api/lang/{code}")
    def lang_get(code: str):
        merged: dict = {}
        for f in lang_files().get(code.lower(), []):
            try:
                merged.update(json.loads(f.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError) as e:
                raise HTTPException(500, f"Sprachdatei {f.name} fehlerhaft: {e}")
        if not merged and code.lower() != "de":
            raise HTTPException(404, "Sprache nicht gefunden")
        return {k: v for k, v in merged.items() if v and not k.startswith("_")}

    # ------------------------------------------------------------ Frontend
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    stamps: dict[str, tuple[tuple[int, int], str]] = {}

    def stamp(rel: str) -> str:
        """Fingerabdruck einer eigenen Datei (Version + Inhalt): ändert sich bei jeder Code-Änderung, auch ohne neue
        Versionsnummer (git pull im Entwicklungsstand) – sonst liefern Browser und Cloudflare weiter das alte app.js."""
        f = STATIC / rel
        try:
            st = f.stat()
        except OSError:
            return __version__
        key = (st.st_mtime_ns, st.st_size)
        if rel not in stamps or stamps[rel][0] != key:
            stamps[rel] = (key, hashlib.sha256(f.read_bytes()).hexdigest()[:10])
        return f"{__version__}-{stamps[rel][1]}"

    def html_page(name: str) -> Response:
        """HTML-Seiten nie cachen und die eigenen Skripte/Stylesheets mit einem Fingerabdruck stempeln – nach einem
        Update passen Seite und Skript so immer zusammen (sonst alte Seite aus dem Cache + neues app.js oder umgekehrt)."""
        html = (STATIC / name).read_text(encoding="utf-8")
        for rel in ("app.js", "quickentry.js", "style.css"):
            html = html.replace(f'"/static/{rel}"', f'"/static/{rel}?v={stamp(rel)}"')
        return Response(html, media_type="text/html", headers={"Cache-Control": "no-cache, must-revalidate"})

    @app.get("/")
    def index():
        return html_page("index.html")

    return app


class Hub:
    """Verwaltet alle offenen WebSockets und verteilt Ereignisse."""

    def __init__(self) -> None:
        self.clients: dict[WebSocket, dict] = {}
        self.lock = asyncio.Lock()

    async def connect(self, ws: WebSocket, nick: str) -> None:
        await ws.accept()
        async with self.lock:
            self.clients[ws] = {"nick": nick, "station_id": None}
        await self.broadcast_presence()

    async def disconnect(self, ws: WebSocket) -> None:
        async with self.lock:
            self.clients.pop(ws, None)
        await self.broadcast_presence()

    def set_status(self, ws: WebSocket, station_id) -> None:
        if ws in self.clients:
            self.clients[ws]["station_id"] = station_id

    async def broadcast_presence(self) -> None:
        await self.broadcast({"type": "presence", "users": list(self.clients.values())})

    async def broadcast(self, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False)
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send_text(data)
            except Exception:  # noqa: BLE001
                dead.append(ws)
        for ws in dead:
            self.clients.pop(ws, None)
