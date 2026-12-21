"""Uses only Playwright's bundled headless Chromium and a local fixture server."""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path.cwd() / 'generated' / 'screens' / 'sync'
info = json.loads((root / 'dashboard-preview.json').read_text())
state = json.loads((Path(info['data']) / 'dashboard.json').read_text())
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    try:
        for theme in ('light', 'dark'):
            context = browser.new_context(viewport={'width': 1280, 'height': 1100}, color_scheme=theme)
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(f"http://127.0.0.1:{info['port']}/?t={state['token']}")
            page.locator('#account-rows tr').first.wait_for()
            for machine in ('All', 'Laptop'):
                page.get_by_role('radio', name=machine, exact=True).click()
                page.wait_for_function("name => document.querySelector('#machines [aria-checked=true]').textContent === name", arg=machine)
                page.wait_for_timeout(500)
                page.screenshot(path=str(root / f'dashboard-{theme}-{machine.lower()}.png'), full_page=True)
                assert page.locator('#banner').is_hidden(), 'dashboard error banner'
            assert not errors, errors
            context.close()
        browser.close()
    finally:
        if browser.is_connected():
            browser.close()
print('Saved four dashboard screenshots.')
