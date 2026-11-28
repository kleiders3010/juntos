# A call that ended still fires events as its links close ("peer", "message"); the page that left must not trip on
# them (2026-11-28: "Cannot read properties of null (reading 'peers')" in attend_test / fwd_test under load: the
# handlers read S.mesh, which Leave sets to null). Beto leaves, then his old call object fires a "peer" and a chat
# "message": no page error, and the "You left the call" screen stays as it is.
#   python worker/leave_race_test.py [base-url]   (local: cd worker && npx wrangler dev -c wrangler.test.toml --port 8798)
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


with sync_playwright() as p:
    b = p.chromium.launch(headless=True, channel="msedge", args=ARGS)

    def person(name):
        pg = b.new_context(locale="en-US", permissions=["camera", "microphone"]).new_page()
        pg.on("pageerror", lambda e: errors.append(f"pageerror ({name}): {e}"))
        return pg

    a = person("Ana")
    a.goto(f"{BASE}/?signal={WS}")
    a.click("#start")
    a.fill("#name", "Ana")
    a.click("#enter")
    a.wait_for_selector("#call:not([hidden])")
    o = person("Beto")
    o.goto(f"{a.url}{'&' if '?' in a.url else '?'}signal={WS}")
    o.fill("#name", "Beto")
    o.click("#enter")
    o.wait_for_selector(OTHER, timeout=20000)
    o.evaluate("() => { window.__old = __S.mesh; }")
    o.click("#bLeave")
    o.wait_for_function("() => !__S.mesh && !document.getElementById('ended').hidden", timeout=15000)
    title = o.inner_text("#endedTitle")
    o.evaluate("""() => {
        const old = window.__old, id = [...old.peers.keys()][0] || 'someone';
        old.dispatchEvent(new CustomEvent('peer', { detail: { id } }));
        old.dispatchEvent(new CustomEvent('message', { detail: { from: id, msg: { k: 'chat', text: 'late hello' } } }));
    }""")
    o.wait_for_timeout(500)
    late = [e for e in errors if e.startswith("pageerror (Beto)")]
    check(not late, f"events from the call that ended don't trip the page ({late[:1]})")
    check(o.is_visible("#ended") and o.inner_text("#endedTitle") == title, f"the 'left the call' screen stays ({o.inner_text('#endedTitle')!r})")
    check(not [e for e in errors if e.startswith("pageerror") and e not in late], "no other page errors")
    b.close()

print("errors:", errors)
print("OK" if not errors else "FAILED")
sys.exit(1 if errors else 0)
