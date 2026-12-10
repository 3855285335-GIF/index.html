from pathlib import Path
from playwright.sync_api import sync_playwright
import os
import tempfile

html = Path(os.environ.get('CHATTER_PREVIEW', Path(__file__).with_name('20261210j.html'))).read_text(encoding='utf-8')
with sync_playwright() as w:
    browser = w.chromium.launch(executable_path=os.environ.get('CHROMIUM', '/usr/bin/chromium'), args=['--no-sandbox', '--disable-dev-shm-usage'])
    ctx = browser.new_context(offline=True, viewport={'width':390,'height':844})
    errors = []
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_content(html)
    assert page.locator('.card').count() == 8
    print('PASS offline load and eight cards')
    assert page.evaluate('document.documentElement.scrollWidth===innerWidth')
    print('PASS mobile no horizontal overflow')
    prompt = page.locator('.card strong').first
    assert prompt.get_attribute('contenteditable') == 'plaintext-only'
    prompt.fill('我们自己的题目')
    assert prompt.inner_text() == '我们自己的题目'
    print('PASS editable card')
    page.on('dialog', lambda d: d.dismiss())
    page.locator('#reset').click()
    assert prompt.inner_text() == '我们自己的题目'
    print('PASS reset cancellation')
    other = ctx.new_page()
    other.on('pageerror', lambda e: errors.append(str(e)))
    other.set_content(html)
    other.locator('.card strong').first.fill('test')
    other.on('dialog', lambda d: d.accept())
    other.locator('#reset').click()
    assert '电影' in other.locator('.card strong').first.inner_text()
    print('PASS confirmed reset')
    other.set_viewport_size({'width':1280,'height':800})
    assert other.evaluate('getComputedStyle(document.querySelector(".sheet")).gridTemplateColumns.split(" ").length') == 2
    print('PASS desktop layout')
    other.emulate_media(media='print')
    assert other.locator('.tools').is_hidden() and other.locator('.card').count() == 8
    with tempfile.TemporaryDirectory() as d:
        other.pdf(path=str(Path(d)/'print.pdf'), prefer_css_page_size=True)
        assert (Path(d)/'print.pdf').stat().st_size > 0
    print('PASS print media and PDF generation')
    assert not errors
    print('PASS no uncaught page errors')
    browser.close()
