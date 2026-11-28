# APP-RULES 243/244 swept from Ronda's UX review (2026-11-28): a sheet with changes isn't thrown away by a tap outside,
# Tab stays inside the sheet, and a field named only by its placeholder has that as its accessible name (also the
# fields drawn later, like the Schedule sheet's). Run: python sheet28_test.py [base-url]
import sys
sys.stdout.reconfigure(encoding='utf-8')
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8798"
errors = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what, flush=True)
    if not ok:
        errors.append(what)


UNNAMED = """() => [...document.querySelectorAll('input[placeholder], textarea[placeholder]')]
    .filter((f) => !f.labels?.length && !f.getAttribute('aria-label')).map((f) => f.id || f.name)"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True, channel="msedge", args=["--disable-gpu"])
    for loc in ("en-US", "es-AR"):
        a = b.new_context(locale=loc, viewport={"width": 1200, "height": 800}).new_page()
        a.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        a.goto(BASE + "/")
        a.wait_for_selector("#schedule")
        check(not a.evaluate(UNNAMED), f"{loc}: the start page's placeholder-only fields have names ({a.evaluate(UNNAMED)})")
        a.click("#schedule")
        a.wait_for_selector(".schedSheet, #schedSheet")
        check(not a.evaluate(UNNAMED), f"{loc}: the Schedule sheet's fields have names ({a.evaluate(UNNAMED)})")
        if loc != "en-US":
            a.context.close()
            continue
        sheet = ".sheet"
        # a tap outside with nothing changed closes it
        a.mouse.click(5, 5)
        a.wait_for_timeout(300)
        check(a.locator(sheet).count() == 0, "a tap outside an unchanged sheet closes it")
        a.click("#schedule")
        a.wait_for_selector(sheet)
        a.fill(f"{sheet} input[name=title]", "Team call")
        a.mouse.click(5, 5)
        a.wait_for_timeout(300)
        check(a.locator(sheet).count() == 1, "a tap outside a sheet with changes leaves it open")
        # Tab stays inside
        inside = True
        for _ in range(25):
            a.keyboard.press("Tab")
            if not a.evaluate("() => !!document.activeElement.closest('.sheet')"):
                inside = False
                break
        check(inside, "Tab stays inside the sheet")
        a.keyboard.press("Escape")
        a.wait_for_timeout(300)
        check(a.locator(sheet).count() == 0, "Esc still closes it")
        # 238: the planned call says this device hosts it
        a.click("#schedule")
        a.wait_for_selector(sheet)
        a.click(f"{sheet} [name=create]")
        ok = True
        try:
            a.wait_for_selector(".plannedSheet .hostHere", timeout=5000)
        except Exception:
            ok = False
        check(ok and "this device" in (a.text_content(".plannedSheet .hostHere") or ""), "238 the planned call says this device hosts it")
        a.context.close()
    check(not [e for e in errors if e.startswith("pageerror")], "no page errors")
    b.close()

print("errors:", errors)
print("OK" if not errors else "FAILED")
sys.exit(1 if errors else 0)
