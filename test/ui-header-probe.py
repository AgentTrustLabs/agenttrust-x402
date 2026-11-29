#!/usr/bin/env python3
"""Probe the built AgentTrust page in headless Chromium (390px viewport).

Checks the global-header wallet control (the single Connect/Disconnect
place) and the Wallet page: initial disconnected state, no duplicate
buttons, no Connect/Disconnect left on the Wallet page, header does not
overflow, and the popover stays inside the viewport. The header control
states are exercised by toggling the same `hidden` attributes the state
machine sets (supporting evidence only; a real wallet connect is not
performed and no session is created).

Usage: python test/ui-header-probe.py http://127.0.0.1:8901/#/wallet
"""
import json
import sys

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8901/#/wallet"
CHROME = "/home/hatch/.cache/ms-playwright/chromium-1187/chrome-linux/chrome"

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL, wait_until="networkidle")
    page.wait_for_timeout(800)

    def probe_state():
        return page.evaluate(
            """() => {
              const q = (id) => document.getElementById(id);
              const vis = (el) => {
                if (!el) return 'MISSING';
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return (el.hidden || cs.display === 'none' || r.width === 0) ? 'NOT-VISIBLE' : 'VISIBLE';
              };
              const header = document.querySelector('.vapi-global-header');
              const headerRect = header ? header.getBoundingClientRect() : null;
              return {
                connect: vis(q('header-connect-btn')),
                loading: vis(q('header-wallet-loading')),
                menu: vis(q('header-wallet-menu-btn')),
                warning: vis(q('header-wallet-warning-btn')),
                disconnectInPopover: vis(q('header-disconnect-btn')),
                popoverOpen: q('header-wallet-popover') ? q('header-wallet-popover').classList.contains('open') : 'MISSING',
                viewWalletLink: q('header-view-wallet-link') ? q('header-view-wallet-link').getAttribute('href') : 'MISSING',
                oldConnectOnPage: !!q('connect-wallet-btn'),
                oldDisconnectOnPage: !!q('disconnect-wallet-btn'),
                walletPageHasStatus: !!q('wallet-status'),
                docScrollWidth: document.documentElement.scrollWidth,
                headerScrollWidth: header ? header.scrollWidth : null,
                headerClientWidth: headerRect ? headerRect.width : null,
                headerOverflow: header ? (header.scrollWidth > header.clientWidth) : null,
              };
            }"""
        )

    def set_header(state):
        # Toggle the same hidden attributes the state machine sets, and
        # mirror the two side effects the real render performs: the
        # Disconnect button is owned by bindWalletUI (visible only while
        # session-active) and the popover closes when the control leaves
        # the connected/warning state.
        page.evaluate(
            """(state) => {
              const q = (id) => document.getElementById(id);
              const connect = q('header-connect-btn');
              const loading = q('header-wallet-loading');
              const menu = q('header-wallet-menu-btn');
              const warning = q('header-wallet-warning-btn');
              const addr = q('header-wallet-addr');
              const disconnect = q('header-disconnect-btn');
              const popover = q('header-wallet-popover');
              if (state === 'session-active') {
                connect.hidden = true; loading.hidden = true;
                menu.hidden = false; warning.hidden = true;
                if (addr) addr.textContent = '4dWn…Zg4d';
                if (disconnect) disconnect.hidden = false;
              } else if (state === 'loading') {
                connect.hidden = true; loading.hidden = false;
                menu.hidden = true; warning.hidden = true;
                if (disconnect) disconnect.hidden = true;
                if (popover) popover.classList.remove('open');
              } else if (state === 'warning') {
                connect.hidden = true; loading.hidden = true;
                menu.hidden = true; warning.hidden = false;
                if (disconnect) disconnect.hidden = false;
              } else {
                connect.hidden = false; loading.hidden = true;
                menu.hidden = true; warning.hidden = true;
                if (disconnect) disconnect.hidden = true;
                if (popover) popover.classList.remove('open');
              }
            }""",
            state,
        )
        page.wait_for_timeout(150)

    result = {"initial (disconnected)": probe_state()}

    # Session-active simulation: the Connected pill must be the only
    # visible header control, and the header must not overflow.
    set_header("session-active")
    result["simulated session-active"] = probe_state()

    # Loading simulation (connecting/verifying/pairing/pending).
    set_header("loading")
    result["simulated loading"] = probe_state()

    # Warning simulation (unconfirmed revocation).
    set_header("warning")
    result["simulated warning"] = probe_state()

    # Popover: open it while session-active and check it stays inside
    # the 390px viewport.
    set_header("session-active")
    page.evaluate(
        """() => {
          document.getElementById('header-wallet-popover').classList.add('open');
        }"""
    )
    page.wait_for_timeout(150)
    result["popover open (session-active)"] = page.evaluate(
        """() => {
          const pop = document.getElementById('header-wallet-popover');
          const r = pop.getBoundingClientRect();
          return {
            open: pop.classList.contains('open'),
            left: Math.round(r.left),
            right: Math.round(r.right),
            width: Math.round(r.width),
            fitsViewport: r.right <= 390 && r.left >= 0,
          };
        }"""
    )

    # Back to disconnected (the real initial state).
    set_header("disconnected")
    result["back to disconnected"] = probe_state()
    result["pageErrors"] = errors
    browser.close()

print(json.dumps(result, indent=2))
