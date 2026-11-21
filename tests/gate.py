"""Speech-gate check: silence must not reach Scribe, speech must.

Plays  noise 25 s → speech 13 s → noise 25 s → speech 8 s → noise 5 s  through Chromium's fake mic
into the real app, with the token endpoint and the Scribe socket mocked (no key, no credits needed).
The mock records when each audio chunk arrives and on which socket.

    python tests/gate.py tests/test.wav

Passes when: no audio is sent during the first 20 s of room noise, the socket closes during the long
silences and reopens on speech (with the pre-roll and previous_text), and nearly all speech is sent.
"""
import functools
import http.server
import json
import sys
import threading
import time
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'tests' / 'out'
SR = 16000


def build(src):
    sr, x = wavfile.read(src)
    assert sr == SR
    x = x.astype(float) / 32768
    if x.ndim > 1:
        x = x.mean(1)
    rng = np.random.default_rng(0)
    noise = lambda s, db: rng.normal(0, 10 ** (db / 20), int(s * SR))
    parts = [('noise', noise(25, -60)), ('speech', x[: 13 * SR]), ('noise', noise(25, -55)),
             ('speech', x[13 * SR: 21 * SR]), ('noise', noise(5, -60))]
    spans, t = [], 0.0
    for kind, a in parts:
        spans.append((kind, t, t + len(a) / SR))
        t += len(a) / SR
    y = np.concatenate([a for _, a in parts])
    path = OUT / 'gate_input.wav'
    wavfile.write(path, SR, (np.clip(y, -1, 1) * 32767).astype(np.int16))
    return path, spans, t


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    httpd.RequestHandlerClass.log_message = lambda *a: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd.server_address[1]


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    wav, spans, total = build(sys.argv[1])
    base = f'http://127.0.0.1:{serve()}/'
    chunks = []  # (t since mic start, socket number, has previous_text)
    sockets = []
    t0 = [None]

    with sync_playwright() as p:
        browser = p.chromium.launch(args=[
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            f'--use-file-for-fake-audio-capture={wav}%noloop',
            '--autoplay-policy=no-user-gesture-required',
        ])
        ctx = browser.new_context(**p.devices['Galaxy S24'], permissions=['microphone'])
        page = ctx.new_page()
        page.route('https://api.elevenlabs.io/v1/single-use-token/**',
                   lambda r: r.fulfill(status=200, content_type='application/json', body='{"token":"t"}'))

        def on_ws(ws):
            n = len(sockets)
            sockets.append({'opened': time.time() - t0[0]})
            ws.send(json.dumps({'message_type': 'session_started'}))

            got = [0]

            def msg(m):
                d = json.loads(m)
                if d.get('message_type') == 'input_audio_chunk':
                    chunks.append((time.time() - t0[0], n, 'previous_text' in d))
                    got[0] += 1
                    if got[0] == 20:  # give the app a sentence so a wake-up has previous_text to send
                        ws.send(json.dumps({'message_type': 'committed_transcript', 'text': f'Sentence {n}.'}))

            ws.on_message(msg)  # no on_close: Playwright 1.60 crashes on a close without a code

        page.route_web_socket('wss://api.elevenlabs.io/**', on_ws)
        page.goto(f'{base}#el=dummy')
        page.click('#main-btn')
        t0[0] = time.time()
        statuses = []
        while time.time() - t0[0] < total + 3:
            time.sleep(1)
            statuses.append((round(time.time() - t0[0]),
                             page.evaluate("document.getElementById('status-text').textContent"),
                             page.evaluate("document.getElementById('timer').textContent"),
                             page.evaluate('window.__lc.stats().idle')))
        stats = page.evaluate('window.__lc.stats()')
        page.screenshot(path=str(OUT / 'gate_quiet.png'))
        browser.close()

    sent_at = np.array([c[0] for c in chunks])
    report = {'spans': spans, 'sockets': sockets, 'chunks': len(chunks), 'stats': stats,
              'statuses': statuses[::5]}
    fails = []
    # Chromium's fake mic does not keep exact time with the file (it ran ~4 s short here), so only the
    # opening silence is checked by time; the rest is checked by totals.
    first = spans[0][2] - 2
    report['chunks_in_opening_silence'] = int((sent_at < first).sum()) if len(sent_at) else 0
    if report['chunks_in_opening_silence']:
        fails.append(f'audio sent during the opening {first:.0f} s of room noise')
    speech_s = sum(b - a for k, a, b in spans if k == 'speech')
    report['sent_s'] = len(chunks) / 10
    report['speech_s'] = speech_s
    report['silence_s'] = total - speech_s
    # Speech spans hold 3 s of digital silence (clip junction); each utterance adds <= 1.9 s (pre-roll + hang).
    if not (speech_s - 5) <= len(chunks) / 10 <= speech_s + 10:
        fails.append(f'sent {len(chunks) / 10:.1f} s for {speech_s:.0f} s of speech')
    idle_at = [t for t, _, _, idle in statuses if idle]
    report['idle_seconds'] = len(idle_at)
    if len(sockets) < 3 or not idle_at:  # start + one wake per speech span
        fails.append('socket was not closed during the long silence / not reopened on speech')
    if len(sockets) >= 2 and not any(c[2] for c in chunks if c[1] >= 1):
        fails.append('no previous_text after wake-up')
    report['fails'] = fails
    (OUT / 'gate.json').write_text(json.dumps(report, indent=1, ensure_ascii=False))
    print(json.dumps(report, indent=1, ensure_ascii=False))
    print('PASS' if not fails else 'FAIL')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
