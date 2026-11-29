"""Computed-style proof: does the CSS `display` on the wallet buttons
override the `hidden` attribute? Loads the built page, reads the computed
`display` of both buttons in the initial disconnected state, then sets the
hidden attributes the way bindWalletUI does for session-active and reads
the computed display again. No wallet, no server, no session involved."""
import json
import os
import sys

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8901/#/wallet"
# The venv's Playwright expects a newer headless shell than is installed;
# launch the installed full Chromium 1187 explicitly.
CHROMIUM = os.path.expanduser("~/.cache/ms-playwright/chromium-1187/chrome-linux/chrome")

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=CHROMIUM, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 390, "height": 844})  # Mises Android width
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_timeout(1500)

    def probe():
        return page.evaluate(
            """() => {
              const c = document.getElementById('connect-wallet-btn');
              const d = document.getElementById('disconnect-wallet-btn');
              const cs = (el) => el ? getComputedStyle(el).display : 'MISSING';
              const vis = (el) => {
                if (!el) return 'MISSING';
                const r = el.getBoundingClientRect();
                return (r.width > 0 && r.height > 0) ? 'VISIBLE' : 'NOT-VISIBLE';
              };
              return {
                connect: { hiddenAttr: c ? c.hidden : null, computedDisplay: cs(c), visibility: vis(c) },
                disconnect: { hiddenAttr: d ? d.hidden : null, computedDisplay: cs(d), visibility: vis(d) },
                walletState: (document.getElementById('wallet-status') || {}).getAttribute?.('data-wallet-state') ?? null,
                duplicateConnect: document.querySelectorAll('#connect-wallet-btn').length,
                duplicateDisconnect: document.querySelectorAll('#disconnect-wallet-btn').length,
              };
            }"""
        )

    initial = probe()
    # Simulate what bindWalletUI sets for session-active:
    #   connect.hidden = true, disconnect.hidden = false
    page.evaluate(
        """() => {
          document.getElementById('connect-wallet-btn').hidden = true;
          document.getElementById('disconnect-wallet-btn').hidden = false;
        }"""
    )
    page.wait_for_timeout(200)
    session_active = probe()
    # Simulate the disconnected state bindWalletUI sets:
    #   connect.hidden = false, disconnect.hidden = true
    page.evaluate(
        """() => {
          document.getElementById('connect-wallet-btn').hidden = false;
          document.getElementById('disconnect-wallet-btn').hidden = true;
        }"""
    )
    page.wait_for_timeout(200)
    disconnected = probe()
    browser.close()

    print(json.dumps({
        "initial (page load, disconnected)": initial,
        "simulated session-active (connect.hidden=true, disconnect.hidden=false)": session_active,
        "simulated disconnected (connect.hidden=false, disconnect.hidden=true)": disconnected,
    }, indent=2))
