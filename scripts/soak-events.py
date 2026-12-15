#!/usr/bin/env python3
"""Event-based testnet soak runner (see AGENTS.md "Live Testnet burn-in").

Runs on the VPS from the repo root, next to .env.prod. Forces the soak events
with small MANUAL LONG positions and checks state after each one:

  E2 manual close, E6 container restart with an OPEN position,
  E4 /kill (SL must stay), E7 reset CB, E5 /kill flatten with 2 positions,
  E1 exchange-side SL fill (tight SL, waits for the market).
  E3 (trailing ratchet) only happens on TURTLE_H4 positions and cannot be forced.

Usage:
  python3 scripts/soak-events.py preflight
  python3 scripts/soak-events.py rounds [N]     # E2, E6, E4, E7, E5, E7 per round (default 2)
  python3 scripts/soak-events.py e1 [N]         # N tight-SL positions, waits for each fill (default 2)
  python3 scripts/soak-events.py e1x [N]        # exchange-first SL fill: app stopped until testnet SL fills
                                                # (with testnet priced above mainnet, e1 always exits locally first)
  python3 scripts/soak-events.py all            # preflight + rounds 2 + e1 2
  python3 scripts/soak-events.py summary        # exchange_orders summary for the report

Refuses to run unless EXECUTION_MODE=BINANCE_TESTNET. The API key is read from
.env.prod on the server and never printed. Stops at the first FAIL and leaves the
state as it is for investigation (open positions keep their exchange SL).
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from decimal import ROUND_DOWN, Decimal

COMPOSE = ["docker", "compose", "-f", "docker-compose.prod.yml", "--env-file", ".env.prod"]
LIVE_ORDER_STATUSES = ("PENDING", "NEW", "PARTIALLY_FILLED", "UNKNOWN")
SL_ROLES = ("INITIAL_SL", "TRAILING_SL", "RESTORE_SL")

TARGET_NOTIONAL_USD = Decimal(os.environ.get("SOAK_NOTIONAL_USD", "12"))
WIDE_SL_PCT = Decimal(os.environ.get("SOAK_WIDE_SL_PCT", "0.015"))
TIGHT_SL_PCT = Decimal(os.environ.get("SOAK_TIGHT_SL_PCT", "0.002"))
E1_MAX_WAIT_SEC = int(os.environ.get("SOAK_E1_MAX_WAIT_SEC", str(6 * 3600)))


class Fail(Exception):
    pass


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(msg):
    print(f"[{now()}] {msg}", flush=True)


def load_env(path=".env.prod"):
    env = {}
    with open(path, encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


ENV = load_env()
API_KEY = ENV.get("BTC_API_KEY", "")
BASE = f"http://{ENV.get('DASHBOARD_BIND') or '127.0.0.1'}:3006/api"
PG_USER = ENV.get("POSTGRES_USER") or "btcquant"
PG_DB = ENV.get("POSTGRES_DB") or "btc_terminal"
RESULTS = []


def api(method, path, body=None, timeout=90):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("X-API-Key", API_KEY)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode() or "null"
            return resp.status, json.loads(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw


def sql(query):
    out = subprocess.run(
        COMPOSE + ["exec", "-T", "postgres", "psql", "-U", PG_USER, "-d", PG_DB, "-At", "-F", "|", "-c", query],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return [row.split("|") for row in out.splitlines() if row]


def q(value):
    return "'" + str(value).replace("'", "''") + "'"


def account():
    row = sql("select bot_enabled, circuit_breaker_tripped, coalesce(circuit_breaker_reason,''), bot_balance_thb "
              "from paper_accounts where id='personal'")[0]
    return {"botEnabled": row[0] == "t", "cbTripped": row[1] == "t", "cbReason": row[2], "botFreeThb": Decimal(row[3])}


def position(pid):
    rows = sql(f"select status, coalesce(close_reason::text,''), rule from positions where id={q(pid)}")
    if not rows:
        raise Fail(f"position {pid} not found in DB")
    return {"status": rows[0][0], "closeReason": rows[0][1], "rule": rows[0][2]}


def orders(pid):
    rows = sql(f"select role, status, client_order_id from exchange_orders where position_id={q(pid)} order by created_at")
    return [{"role": r[0], "status": r[1], "clientOrderId": r[2]} for r in rows]


def open_orders():
    status, body = api("GET", "/trading/execution/open-orders")
    if status != 200 or not isinstance(body, list):
        raise Fail(f"open-orders failed: {status} {body}")
    return body


def reconcile_ok(label, tries=6, gap=20):
    last = None
    for i in range(tries):
        status, rep = api("POST", "/trading/execution/reconcile")
        last = rep
        if status in (200, 201) and isinstance(rep, dict) and rep.get("ok") is True:
            log(f"{label}: reconcile ok (drift {rep.get('driftBtc')}, openOrders {rep.get('openOrdersCount')})")
            return rep
        log(f"{label}: reconcile not ok yet ({i + 1}/{tries}): {json.dumps(rep, ensure_ascii=False)[:400]}")
        time.sleep(gap)
    raise Fail(f"{label}: reconcile never ok: {json.dumps(last, ensure_ascii=False)[:600]}")


def book(url):
    with urllib.request.urlopen(url, timeout=15) as resp:
        data = json.loads(resp.read().decode())
    return Decimal(data["bidPrice"]), Decimal(data["askPrice"])


def ref_prices():
    main_bid, main_ask = book("https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT")
    test_bid, test_ask = book("https://testnet.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT")
    gap_bps = (test_bid - main_bid) / main_bid * 10000
    return min(main_bid, test_bid), max(main_ask, test_ask), gap_bps.quantize(Decimal("0.01"))


def fx_rate():
    rows = sql("select fx_rate_at_entry from positions where fx_rate_at_entry > 0 order by opened_at desc limit 1")
    return Decimal(rows[0][0]) if rows else Decimal("35")


def wait_health(max_sec=240):
    start = time.time()
    while time.time() - start < max_sec:
        try:
            with urllib.request.urlopen(BASE + "/health", timeout=10) as resp:
                body = json.loads(resp.read().decode())
                if body.get("status") == "ok" and body.get("marketWs") == "connected" and body.get("lastTickAgeSec", 99) < 15:
                    log(f"health ok (uptime {body.get('uptimeSec')}s)")
                    return body
        except Exception:  # noqa: BLE001 - container restarting
            pass
        time.sleep(5)
    raise Fail("health not ok after restart")


def record(event, ok, detail):
    RESULTS.append({"at": now(), "event": event, "ok": ok, "detail": detail})
    log(f"{'PASS' if ok else 'FAIL'} {event}: {detail}")
    if not ok:
        raise Fail(f"{event}: {detail}")


def open_long(tag, sl_pct):
    bid, ask, gap = ref_prices()
    acc = account()
    fx = fx_rate()
    notional_usd = min(TARGET_NOTIONAL_USD, (acc["botFreeThb"] / fx) * Decimal("0.45"))
    if notional_usd < Decimal("7"):
        raise Fail(f"bot wallet too small for 2 positions: botFree {acc['botFreeThb']} THB")
    stop = (bid * (Decimal(1) - sl_pct)).quantize(Decimal("0.01"), rounding=ROUND_DOWN)
    risk_thb = max(Decimal("1"), (notional_usd * sl_pct * fx)).quantize(Decimal("0.01"))
    body = {"side": "LONG", "stopLoss": str(stop), "riskThb": str(risk_thb), "setupTag": tag,
            "entryNote": "soak-events.py forced event"}
    status, resp = api("POST", "/trading/positions", body)
    if status not in (200, 201):
        raise Fail(f"open {tag} failed: {status} {json.dumps(resp, ensure_ascii=False)[:400]}")
    rows = sql(f"select id from positions where setup_tag={q(tag)} order by opened_at desc limit 1")
    if not rows:
        raise Fail(f"open {tag}: no DB row")
    pid = rows[0][0]
    for _ in range(12):
        sl = [o for o in orders(pid) if o["role"] in SL_ROLES and o["status"] == "NEW"]
        if position(pid)["status"] == "OPEN" and sl:
            log(f"opened {tag} id={pid} stop={stop} riskThb={risk_thb} testnet-mainnet gap={gap}bps sl={sl[-1]['clientOrderId']}")
            return pid
        time.sleep(5)
    raise Fail(f"open {tag} id={pid}: no OPEN + NEW exchange SL within 60s: {orders(pid)}")


def wait_closed(pid, max_sec, poll=10):
    start = time.time()
    while time.time() - start < max_sec:
        p = position(pid)
        if p["status"] == "CLOSED":
            return p
        time.sleep(poll)
    raise Fail(f"position {pid} not CLOSED after {max_sec}s: {position(pid)}")


def check_closed_clean(event, pid):
    p = position(pid)
    live = [o for o in orders(pid) if o["status"] in LIVE_ORDER_STATUSES]
    client_ids = {o["clientOrderId"] for o in orders(pid)}
    on_exchange = [o["clientOrderId"] for o in open_orders() if o.get("clientOrderId") in client_ids]
    rep = reconcile_ok(event)
    acc = account()
    ok = p["status"] == "CLOSED" and not live and not on_exchange and not acc["cbTripped"]
    record(event, ok, f"pos={pid} close={p['closeReason']} liveRows={live} onExchange={on_exchange} "
                      f"cb={acc['cbTripped']} drift={rep.get('driftBtc')}")


def bot_positions_open():
    return sql("select count(*) from positions where status in ('OPEN','CLOSING') and is_simulated=false and rule<>'MANUAL'")[0][0]


def e2(r):
    pid = open_long(f"SOAK-E2-r{r}-{int(time.time())}", WIDE_SL_PCT)
    status, resp = api("POST", f"/trading/positions/{pid}/close")
    if status not in (200, 201):
        raise Fail(f"E2 close failed: {status} {resp}")
    wait_closed(pid, 90, 5)
    check_closed_clean(f"E2 manual close r{r}", pid)


def e6(r):
    pid = open_long(f"SOAK-E6-r{r}-{int(time.time())}", WIDE_SL_PCT)
    subprocess.run(COMPOSE + ["restart", "btc-terminal"], check=True)
    wait_health()
    time.sleep(30)
    rep = reconcile_ok(f"E6 restart r{r}")
    p = position(pid)
    sl = [o for o in orders(pid) if o["role"] in SL_ROLES and o["status"] == "NEW"]
    on_exchange = {o.get("clientOrderId") for o in open_orders()}
    acc = account()
    ok = p["status"] == "OPEN" and len(sl) == 1 and sl[0]["clientOrderId"] in on_exchange and not acc["cbTripped"]
    record(f"E6 restart with OPEN r{r}", ok, f"pos={pid} status={p['status']} sl={sl} cb={acc['cbTripped']} drift={rep.get('driftBtc')}")
    api("POST", f"/trading/positions/{pid}/close")
    wait_closed(pid, 90, 5)
    check_closed_clean(f"E2 manual close (after E6) r{r}", pid)


def reset_cb(enable_bot):
    """Reset the CB, retrying once on the expected drawdown 409: a non-drawdown trip whose kept
    peak is past maxDrawdownPct is refused once and re-labelled DRAWDOWN; the second reset accepts
    the drawdown and re-anchors the peak."""
    status, resp = api("POST", "/trading/execution/reset-circuit-breaker", {"enableBot": enable_bot})
    if status == 409 and "Drawdown" in json.dumps(resp, ensure_ascii=False):
        log(f"reset CB: 409 drawdown re-label ({str(resp)[:160]}); resetting again to accept it")
        status, resp = api("POST", "/trading/execution/reset-circuit-breaker", {"enableBot": enable_bot})
    return status, resp


def e7(r, label, enable_bot):
    status, resp = reset_cb(enable_bot)
    acc = account()
    ok = status in (200, 201) and not acc["cbTripped"] and acc["botEnabled"] == enable_bot
    record(f"E7 reset CB ({label}) r{r}", ok, f"http={status} cb={acc['cbTripped']} botEnabled={acc['botEnabled']} resp={str(resp)[:200]}")


def e4(r, bot_was_enabled):
    pid = open_long(f"SOAK-E4-r{r}-{int(time.time())}", WIDE_SL_PCT)
    status, resp = api("POST", "/trading/execution/kill-switch", {"reason": f"soak E4 r{r}", "flatten": False})
    if status not in (200, 201):
        raise Fail(f"E4 kill failed: {status} {resp}")
    time.sleep(5)
    p = position(pid)
    sl = [o for o in orders(pid) if o["role"] in SL_ROLES and o["status"] == "NEW"]
    on_exchange = {o.get("clientOrderId") for o in open_orders()}
    acc = account()
    rep = reconcile_ok(f"E4 kill r{r}")
    ok = p["status"] == "OPEN" and len(sl) == 1 and sl[0]["clientOrderId"] in on_exchange and acc["cbTripped"] and not acc["botEnabled"]
    record(f"E4 kill (no flatten) r{r}", ok, f"pos={pid} status={p['status']} slKept={bool(sl)} cb={acc['cbTripped']} "
                                           f"botEnabled={acc['botEnabled']} drift={rep.get('driftBtc')}")
    e7(r, "after E4", bot_was_enabled)
    api("POST", f"/trading/positions/{pid}/close")
    wait_closed(pid, 90, 5)
    check_closed_clean(f"E2 manual close (after E4) r{r}", pid)


def e5(r, bot_was_enabled):
    if bot_positions_open() != "0":
        record(f"E5 kill flatten r{r}", True, "SKIPPED: bot (non-MANUAL) positions are open; flatten would close them")
        return
    a = open_long(f"SOAK-E5a-r{r}-{int(time.time())}", WIDE_SL_PCT)
    b = open_long(f"SOAK-E5b-r{r}-{int(time.time())}", WIDE_SL_PCT)
    status, resp = api("POST", "/trading/execution/kill-switch", {"reason": f"soak E5 r{r}", "flatten": True}, timeout=180)
    if status not in (200, 201):
        raise Fail(f"E5 kill flatten failed: {status} {resp}")
    for pid in (a, b):
        wait_closed(pid, 120, 5)
    rep = reconcile_ok(f"E5 kill flatten r{r}")
    acc = account()
    live = [o for pid in (a, b) for o in orders(pid) if o["status"] in LIVE_ORDER_STATUSES]
    ids = {o["clientOrderId"] for pid in (a, b) for o in orders(pid)}
    on_exchange = [o.get("clientOrderId") for o in open_orders() if o.get("clientOrderId") in ids]
    ok = not live and not on_exchange and acc["cbTripped"]
    record(f"E5 kill flatten x2 r{r}", ok, f"pos={a},{b} close={position(a)['closeReason']},{position(b)['closeReason']} "
                                          f"liveRows={live} onExchange={on_exchange} drift={rep.get('driftBtc')}")
    e7(r, "after E5", bot_was_enabled)


def e1(n):
    pid = open_long(f"SOAK-E1-n{n}-{int(time.time())}", TIGHT_SL_PCT)
    log(f"E1 n{n}: waiting up to {E1_MAX_WAIT_SEC}s for the SL to fill (tight SL {TIGHT_SL_PCT})")
    p = wait_closed(pid, E1_MAX_WAIT_SEC, 15)
    sl_rows = [o for o in orders(pid) if o["role"] in SL_ROLES]
    exch_fill = any(o["status"] == "FILLED" for o in sl_rows)
    _, _, gap = ref_prices()
    check_closed_clean(f"E1 SL fill n{n}", pid)
    RESULTS[-1]["detail"] += f" path={'exchange SL FILLED' if exch_fill else 'local exit'} reason={p['closeReason']} gapNow={gap}bps"
    log(RESULTS[-1]["detail"])


def binance_order(client_order_id):
    import hashlib
    import hmac
    import urllib.parse

    base = ENV.get("BINANCE_BASE_URL") or "https://testnet.binance.vision"
    if "testnet" not in base:
        raise Fail(f"refusing signed call to non-testnet {base}")
    params = urllib.parse.urlencode({"symbol": "BTCUSDT", "origClientOrderId": client_order_id,
                                     "timestamp": int(time.time() * 1000), "recvWindow": 10000})
    sig = hmac.new(ENV["BINANCE_API_SECRET"].encode(), params.encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"{base}/api/v3/order?{params}&signature={sig}",
                                 headers={"X-MBX-APIKEY": ENV["BINANCE_API_KEY"]})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())


def e1x(n):
    """Exchange-first SL fill: the app is stopped while the testnet SL fills, so only
    reconcile can settle it after boot (the #35 path). Local exit cannot win the race."""
    pid = open_long(f"SOAK-E1X-n{n}-{int(time.time())}", TIGHT_SL_PCT)
    sl = [o for o in orders(pid) if o["role"] in SL_ROLES and o["status"] == "NEW"][-1]["clientOrderId"]
    log(f"E1x n{n}: stopping btc-terminal, waiting up to {E1_MAX_WAIT_SEC}s for {sl} to fill on testnet")
    subprocess.run(COMPOSE + ["stop", "btc-terminal"], check=True)
    try:
        start = time.time()
        while True:
            o = binance_order(sl)
            if o.get("status") == "FILLED":
                log(f"E1x n{n}: testnet SL FILLED qty={o.get('executedQty')} quote={o.get('cummulativeQuoteQty')}")
                break
            if o.get("status") not in ("NEW", "PARTIALLY_FILLED"):
                raise Fail(f"E1x n{n}: testnet SL ended {o.get('status')}")
            if time.time() - start > E1_MAX_WAIT_SEC:
                raise Fail(f"E1x n{n}: SL not filled within {E1_MAX_WAIT_SEC}s")
            time.sleep(20)
    finally:
        subprocess.run(COMPOSE + ["up", "-d", "btc-terminal"], check=True)
    wait_health()
    time.sleep(20)
    reconcile_ok(f"E1x n{n}")
    p = wait_closed(pid, 300, 10)
    sl_row = [o for o in orders(pid) if o["clientOrderId"] == sl][0]
    check_closed_clean(f"E1x exchange-first SL fill n{n}", pid)
    RESULTS[-1]["detail"] += f" reason={p['closeReason']} slRow={sl_row['status']}"
    if p["closeReason"] != "STOP_LOSS" or sl_row["status"] != "FILLED":
        record(f"E1x settle shape n{n}", False, RESULTS[-1]["detail"])
    log(RESULTS[-1]["detail"])


def preflight():
    if ENV.get("EXECUTION_MODE") != "BINANCE_TESTNET" or "testnet" not in (ENV.get("BINANCE_BASE_URL") or "https://testnet.binance.vision"):
        raise Fail(f"refusing: EXECUTION_MODE={ENV.get('EXECUTION_MODE')} BINANCE_BASE_URL={ENV.get('BINANCE_BASE_URL')}")
    if not API_KEY:
        raise Fail("BTC_API_KEY missing in .env.prod")
    status, st = api("GET", "/trading/execution/status")
    if status != 200 or st.get("mode") != "BINANCE_TESTNET":
        raise Fail(f"running app is not BINANCE_TESTNET: {status} {st}")
    image = subprocess.run(["docker", "inspect", "--format", "{{.Config.Image}}", "btc-quant-terminal-btc-terminal-1"],
                           capture_output=True, text=True).stdout.strip()
    acc = account()
    log(f"image={image} mode={st.get('mode')} botEnabled={acc['botEnabled']} cb={acc['cbTripped']} "
        f"cbReason={acc['cbReason'][:120]!r} botFree={acc['botFreeThb']} THB botPositionsOpen={bot_positions_open()}")
    if ENV.get("BTC_IMAGE_TAG", "") not in image:
        raise Fail(f"running image {image} != .env.prod BTC_IMAGE_TAG {ENV.get('BTC_IMAGE_TAG')}")
    reconcile_ok("preflight")
    if acc["cbTripped"]:
        # MANUAL opens are refused (409) while the CB is tripped, so every event would fail at open_long.
        # Keep the bot's current enablement: the reset must not switch the bot on.
        log(f"preflight: CB tripped ({acc['cbReason'][:120]!r}); resetting it so the MANUAL soak opens are allowed "
            f"(reconcile is ok, botEnabled stays {acc['botEnabled']})")
        e7(0, "pre-existing trip", acc["botEnabled"])
    return acc


def rounds(n):
    acc = preflight()
    bot_was_enabled = acc["botEnabled"]
    for r in range(1, n + 1):
        e2(r)
        e6(r)
        e4(r, bot_was_enabled)
        e5(r, bot_was_enabled)


def summary():
    rows = sql("select role, status, count(*) from exchange_orders where venue='BINANCE_TESTNET' group by 1,2 order by 1,2")
    print("role|status|count")
    for row in rows:
        print("|".join(row))
    exp = sql("select count(*) filter (where status='EXPIRED'), count(*) from exchange_orders "
              "where venue='BINANCE_TESTNET' and role='EXIT_SELL'")[0]
    print(f"EXIT_SELL expired {exp[0]}/{exp[1]}")
    stuck = sql("select count(*) from positions where status='CLOSING'")[0][0]
    live = sql("select count(*) from exchange_orders where status in ('PENDING','UNKNOWN') "
               "and updated_at < now() - interval '10 minutes'")[0][0]
    print(f"CLOSING positions: {stuck} · PENDING/UNKNOWN orders older than 10m: {live}")


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "preflight"
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 2
    try:
        if cmd == "preflight":
            preflight()
        elif cmd == "rounds":
            rounds(n)
        elif cmd == "e1":
            preflight()
            for i in range(1, n + 1):
                e1(i)
        elif cmd == "e1x":
            preflight()
            for i in range(1, n + 1):
                e1x(i)
        elif cmd == "all":
            rounds(2)
            for i in range(1, 3):
                e1(i)
        elif cmd == "summary":
            summary()
            return 0
        else:
            print(__doc__)
            return 2
    except (Fail, subprocess.CalledProcessError) as e:
        log(f"STOPPED: {e}")
        return 1
    finally:
        if RESULTS:
            print("\n=== RESULTS ===")
            for res in RESULTS:
                print(f"{res['at']} {'PASS' if res['ok'] else 'FAIL'} {res['event']} :: {res['detail']}")
    log("done, all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
