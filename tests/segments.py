"""Sentence joining check: a speaker who pauses mid-sentence must not split the caption.

Feeds scripted Scribe messages straight into the app (window.__lc.feed, no socket, no key) with
Google translation mocked, then reads the caption list.

    python tests/segments.py
"""
import functools
import http.server
import json
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent

# Commits as Scribe sent them on 2026-11-21 (Tablo interview).
COMMITS = [
    "Question three.",
    "What parts of yourself have you lost while trying to become the person...",
    "Others expecting you to be.",
    "Um, I think...",
    "From that point till now is me trying to regain...",
    "The parts of myself that I lost while trying to become the person...",
    "My parents or, or adults ex- expecting me to be.",
    "I, I have this song...",
]
EXPECT = [
    "Question three.",
    "What parts of yourself have you lost while trying to become the person... Others expecting you to be.",
    "Um, I think... From that point till now is me trying to regain... The parts of myself that I lost while "
    "trying to become the person... My parents or, or adults ex- expecting me to be.",
    "I, I have this song...",  # held, then shown after 4 s of nothing more
]


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    httpd.RequestHandlerClass.log_message = lambda *a: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd.server_address[1]


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])
        ctx = browser.new_context(**p.devices['Galaxy S24'], permissions=['microphone'])
        page = ctx.new_page()
        page.route('https://api.elevenlabs.io/**', lambda r: r.fulfill(status=200, body='{"token":"t"}'))
        page.route_web_socket('wss://api.elevenlabs.io/**', lambda ws: None)
        page.route('https://translate.googleapis.com/**', lambda r: r.fulfill(
            status=200, content_type='application/json', body=json.dumps([[['(ko)', '']]])))
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'http://127.0.0.1:{serve()}/#el=dummy')
        page.click('#main-btn')  # the hold timeout runs on the 1 s tick, which needs a running session
        time.sleep(1)
        page.evaluate("window.__lc.feed({message_type: 'session_started'})")
        for c in COMMITS:
            words = c.split()
            for i in range(1, len(words) + 1):
                page.evaluate('m => window.__lc.feed(m)', {'message_type': 'partial_transcript', 'text': ' '.join(words[:i])})
            page.evaluate('m => window.__lc.feed(m)', {'message_type': 'committed_transcript', 'text': c})
            time.sleep(0.3)
        time.sleep(5.5)
        got = page.evaluate("[...document.querySelectorAll('#segments .seg .en')].map(e => e.textContent)")
        browser.close()
    print(json.dumps(got, indent=1))
    ok = got == EXPECT and not errors
    if errors:
        print('page errors:', errors)
    print('PASS' if ok else 'FAIL')
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
