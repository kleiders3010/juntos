# The signalling heartbeat in a call (APP-RULES 251, swept from Ronda 2026-11-28): Ana's link to the server goes
# silent without closing (a phone that changed networks); her page finds out from the unanswered "ping", opens a new
# link, and someone who joins after that still reaches her. ?beat=0.1 makes the heartbeat ten times shorter.
#   python worker/heartbeat_ui_test.py [base-url]   (local: cd worker && npx wrangler dev -c wrangler.test.toml --port 8798)
# Local only: the live page starts a call over public relays and uses our server later, so there is no server link
# to watch at first (live: the servers answer "pong", checked directly).
import sys

sys.stdout.reconfigure(encoding="utf-8")
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8798"
WS = BASE.replace("http", "ws", 1)
ARGS = ["--disable-gpu", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"]
OTHER = '.tile:not([data-id="me"])'
errors = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what, flush=True)
    if not ok:
        errors.append(what)


def soft(fn, *a, **k):
    try:
        fn(*a, **k)
        return True
    except Exception:
        return False


with sync_playwright() as p:
    b = p.chromium.launch(headless=True, channel="msedge", args=ARGS)

    def person():
        pg = b.new_context(locale="en-US", permissions=["camera", "microphone"]).new_page()
        pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        return pg

    a = person()
    links = {"n": 0, "silent": False}

    def relay(ws):
        links["n"] += 1
        mine = links["n"]
        server = ws.connect_to_server()
        ws.on_message(lambda m: None if (links["silent"] and mine == 1) else server.send(m))
        server.on_message(lambda m: None if (links["silent"] and mine == 1) else ws.send(m))

    a.route_web_socket(lambda u: "/ws/" in u, relay)
    a.goto(f"{BASE}/?signal={WS}&beat=0.1")
    a.click("#start")
    a.fill("#name", "Ana")
    a.click("#enter")
    a.wait_for_selector("#call:not([hidden])")
    a.wait_for_function("() => __S.joined", timeout=15000)
    check(links["n"] >= 1, f"Ana's page talks to the server ({links['n']} link)")

    # a page too busy to read its messages for a while (a slow phone in a big call) keeps a healthy link: the answer
    # came, the page just hadn't read it when its timer ran
    a.wait_for_timeout(2500)
    calm = links["n"]
    for _ in range(4):
        a.evaluate("() => { const end = Date.now() + 2500; while (Date.now() < end); }")
        a.wait_for_timeout(300)
    a.wait_for_timeout(2500)
    check(links["n"] == calm, f"a busy page keeps its healthy link ({calm} -> {links['n']} links)")

    before = links["n"]
    links["silent"] = True
    for _ in range(40):  # up to 10 s: at ?beat=0.1 a ping every 2 s, its answer awaited 0.8 s
        if links["n"] > before:
            break
        a.wait_for_timeout(250)
    check(links["n"] > before, f"a silent link is found and a new one opened ({before} -> {links['n']} links)")

    o = person()
    url = a.url.replace("&beat=0.1", "").replace("?beat=0.1&", "?")
    o.goto(f"{url}{'&' if '?' in url else '?'}signal={WS}")
    o.fill("#name", "Beto")
    o.click("#enter")
    met = soft(a.wait_for_selector, OTHER, timeout=25000)
    check(met, "someone who joins after that still reaches Ana")

    check(not [e for e in errors if e.startswith("pageerror")], "no page errors")
    b.close()

print("errors:", errors)
print("OK" if not errors else "FAILED")
sys.exit(1 if errors else 0)
