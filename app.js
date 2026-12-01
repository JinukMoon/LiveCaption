/**
 * LiveCaption — live English speech → text → Korean.
 * - Speech to text: ElevenLabs Scribe v3 Live (WebSocket, single-use token fetched in the browser)
 * - Translation: Gemini first; Google Translate (no key) when Gemini is missing or failing
 * Keys live in localStorage only.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const LS = {
    el: 'lc_el_key',
    gm: 'lc_gm_key',
    model: 'lc_gm_model',
    terms: 'lc_terms',
    scale: 'lc_scale',
    segs: 'lc_segments',
  };
  // Keys the HighlightExpression app stores on the same github.io origin.
  const LEGACY = { el: 'practice_elevenlabs_key', gm: 'practice_gemini_key' };

  const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
  const DEFAULT_TERMS = [
    'DFT', 'VASP', 'MLIP', 'SevenNet', 'MACE', 'CatBench', 'adsorption energy', 'binding energy',
    'electrocatalysis', 'catalyst', 'NEB', 'transition state', 'activation barrier', 'slab',
    'step site', 'terrace', 'ruthenium', 'fine-tuning', 'distillation', 'Gibbs free energy',
    'd-band center', 'overpotential', 'machine learning interatomic potential',
    'hydrogen evolution reaction', 'oxygen evolution reaction',
  ].join(', ');

  // Always added after the terms saved in settings, so new ones arrive with an app update (2026-11-21).
  // Scribe uses the first 50 terms of 20 characters or less; the rest still help translation.
  const BUILTIN_TERMS = [
    'Jeong Woo Han', 'UMA', 'NequIP', 'Allegro', 'CHGNet', 'MatterSim', 'eSEN', 'FairChem', 'Open Catalyst',
    'OMat24', 'LAMMPS', 'ASE', 'teacher model', 'student model', 'active learning', 'foundation model',
    'equivariant', 'message passing', 'on-the-fly', 'CI-NEB', 'SEIRAS', 'Fe-N-C', 'nitrate reduction',
    'intermetallic', 'high-entropy', 'molybdenum carbide', 'MoC', 'MnO2', 'iridium', 'polymorph', 'Pourbaix',
    'Bader charge', 'phonon', 'Hubbard U', 'Tafel slope', 'volcano plot', 'scaling relation',
    'interfacial water', 'Faradaic efficiency', 'turnover frequency', 'CO2RR', 'Matlantis', 'AI4Mat',
    'NeurIPS', 'knowledge distillation', 'potential energy surface', 'high-entropy intermetallic',
    'nitrate reduction reaction', 'CO2 reduction reaction', 'nitric oxide reduction', 'electric double layer',
  ];

  const TOKEN_URL = 'https://api.elevenlabs.io/v1/single-use-token/realtime_scribe';
  const STT_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
  const VAD_SILENCE_SECS = 0.8; // pause that closes a segment
  const QUEUE_MAX = 150; // 100 ms chunks kept while (re)connecting = 15 s
  const MAX_BUFFERED = 512 * 1024; // unsent bytes that mean the socket is dead or hopelessly slow
  // Scribe ended a session after ~19 min in testing (clean close, no error). Switch earlier, at a pause.
  const ROLLOVER_MS = 15 * 60e3;
  // Speech gate: Scribe bills every second of audio sent, so silence stays on the phone.
  const GATE_RATIO = 2.5; // a chunk this many times louder than the room's quietest is speech (~8 dB)
  const GATE_MIN_RMS = 0.0018; // ~-55 dBFS: never treat anything quieter as speech
  const GATE_FLOOR_CHUNKS = 100; // noise floor = quietest chunk of the last 10 s
  const GATE_PREROLL = 3; // chunks sent from before the onset so the first syllable is not clipped
  const GATE_HANG = 15; // quiet chunks still sent after speech: Scribe needs 0.8 s of silence to commit
  const IDLE_CLOSE_MS = 20e3; // quiet this long closes the socket; the next speech opens a new one
  const KEEP_SEGMENTS = 1500; // ~3 h of lecture
  const PROVISIONAL_MIN_WORDS = 8; // shorter sentences are finished before this matters
  const PROVISIONAL_STEP_WORDS = 5;
  const PROVISIONAL_GAP_MS = 1500;
  // A sentence inside a partial is handed over once this many words follow it;
  // Scribe may still revise the last few words of a partial.
  const STABLE_WORDS = 5;
  const SENTENCE_END = /[.?!]["'’”)\]]?$/;
  const TRAILING_OFF = /(?:\.\.|…|[-–—,])["'’”)\]]?$/; // "the person..." is a pause, not the end of a sentence
  const HOLD_MAX_WORDS = 50; // a held fragment this long is shown anyway
  const HOLD_MS = 4000; // and so is one the speaker never continues
  const ABBREV = /^(?:Dr|Mr|Mrs|Ms|Prof|St|Jr|vs|etc|al|Fig|Figs|Eq|Eqs|Ref|Refs|No|approx|ca|cf|e\.g|i\.e|a\.m|p\.m|U\.S)\.$/i;

  // ─── storage ───

  function raw(k) {
    try {
      return localStorage.getItem(k);
    } catch (e) {
      return null;
    }
  }

  function load(k, d = '') {
    const v = raw(k);
    return v === null ? d : v;
  }

  function save(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch (e) {
      /* storage unavailable (private mode) */
    }
  }

  // The legacy key is used only until this app has saved its own (even an empty one).
  const elKey = () => raw(LS.el) ?? load(LEGACY.el);
  const gmKey = () => raw(LS.gm) ?? load(LEGACY.gm);
  const gmModel = () => load(LS.model) || DEFAULT_MODEL;

  function termList() {
    const seen = new Set();
    return load(LS.terms, DEFAULT_TERMS)
      .split(/[,\n]/)
      .concat(BUILTIN_TERMS)
      .map((t) => t.trim())
      .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  }

  // Scribe rejects the whole session if any keyterm is over 20 characters; at most 50 terms.
  const sttTerms = () => termList().filter((t) => t.length <= 20).slice(0, 50);

  // ─── state ───

  let running = false;
  let session = 0; // bumped by start/stop so late async results from an old run are dropped
  let connGen = 0; // bumped by every connect attempt and by stop
  let ws = null;
  let reconnectTimer = null;
  let reconnectDelay = 500;
  let failures = 0;
  let sessionAt = 0; // when the current Scribe session started
  let rolloverMs = ROLLOVER_MS;
  let queue = [];
  let prevText = ''; // context for the first chunk after a reconnect
  let audio = null; // { ctx, stream, node }
  let lastChunkAt = 0;
  let hiddenAt = 0;
  let wakeLock = null;
  let wakePending = false;
  let startedAt = 0;
  let tickTimer = null;
  let resumeOnTap = false;
  let gate = newGate();
  let sentChunks = 0; // 100 ms chunks sent (or queued) to Scribe this run = billed time
  let idle = false; // socket closed on purpose during a long silence
  let held = ''; // committed words that did not end a sentence; joined to what comes next
  let heldAt = 0;
  let termsDirty = false; // keyterms changed while listening: reconnect at the next pause

  let segments = []; // { en, ko, ph, t } or { divider, t }
  const nodes = new WeakMap();
  let live = newLive();

  let gmOffUntil = 0; // Gemini skipped until this time after a hard failure
  let gmTimeouts = 0;
  let engine = { name: '', reason: '' };

  // en: unfinished text shown live; done: words of the current server segment already handed over.
  function newLive(done = 0) {
    return { en: '', ko: '', done, words: 0, at: 0, busy: false };
  }

  function newGate() {
    return { hist: [], open: false, quiet: GATE_HANG, quietAt: Date.now(), pre: [] };
  }

  // ─── small UI helpers ───

  function setStatus(kind, text) {
    $('status').className = 'status ' + kind;
    $('status-text').textContent = text;
  }

  let noticeTimer = null;
  let noticeTap = null; // what tapping the current notice does besides dismissing it
  function notice(msg, kind = 'warn', ms = 0, onTap = null) {
    const el = $('notice');
    clearTimeout(noticeTimer);
    noticeTap = onTap;
    if (!msg) {
      el.hidden = true;
      return;
    }
    el.textContent = msg;
    el.className = kind;
    el.hidden = false;
    if (ms) noticeTimer = setTimeout(() => notice(''), ms);
  }

  function setEngine(name, reason = '') {
    if (engine.name === name && engine.reason === reason) return;
    engine = { name, reason };
    const chip = $('engine');
    chip.hidden = !name;
    chip.textContent = name === 'gemini' ? 'Gemini' : name === 'google' ? 'Google 번역' : '번역 오류';
    chip.className = 'chip' + (name === 'gemini' ? '' : ' fallback');
    chip.title = reason;
  }

  function setMainBtn() {
    const b = $('main-btn');
    b.textContent = running ? '멈춤' : '듣기 시작';
    b.className = 'main ' + (running ? 'stop' : 'start');
  }

  function onTick() {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor(s / 60) % 60).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    const b = Math.round(sentChunks / 10);
    const billed = Math.floor(b / 60) + ':' + String(b % 60).padStart(2, '0');
    $('timer').textContent = (h ? h + ':' : '') + mm + ':' + ss + ' · 전송 ' + billed;
    $('timer').title = 'ElevenLabs에 보낸(과금되는) 음성 시간';
    idleCheck();
    holdCheck();
    watchdog();
  }

  function applyScale() {
    document.documentElement.style.setProperty('--scale', load(LS.scale, '1'));
  }

  function stamp(t) {
    return new Date(t).toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // Scribe runs with language_code=en, so any Hangul means the speaker switched to Korean.
  function isKorean(text) {
    return /[가-힣]/.test(text);
  }

  // ─── caption feed ───

  const feed = $('feed');

  function atBottom() {
    return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
  }

  // Keep following new captions unless the user scrolled up to read something.
  function keepPosition(stick) {
    if (stick) feed.scrollTop = feed.scrollHeight;
    $('jump').hidden = stick || atBottom();
  }

  function updateEmpty() {
    $('empty').hidden = segments.length > 0 || !!live.en;
    $('empty-msg').innerHTML = running
      ? '듣고 있어요<br>말소리가 들리면 여기에 자막이 나와요'
      : '폰을 소리 나는 쪽에 두고<br><b>듣기 시작</b>을 누르세요';
    $('empty-key').hidden = !!elKey();
    $('clear-btn').disabled = $('share-btn').disabled = !segments.length;
  }

  function segNode(seg) {
    const div = document.createElement('div');
    nodes.set(seg, div);
    if (seg.divider) {
      div.className = 'divider';
      div.textContent = seg.divider;
      return div;
    }
    div.className = 'seg';
    div.innerHTML = '<p class="ko"></p><p class="en"></p>';
    div.addEventListener('click', () => {
      if (seg.failed) translateSeg(seg);
    });
    fillSeg(seg);
    return div;
  }

  function fillSeg(seg) {
    const div = nodes.get(seg);
    if (!div || seg.divider) return;
    const stick = atBottom();
    const ko = div.firstChild;
    ko.textContent = seg.ko || (seg.failed ? '번역 실패 · 탭해서 다시' : seg.ph || '…');
    ko.classList.toggle('pending', !seg.ko);
    div.lastChild.textContent = seg.en;
    keepPosition(stick);
  }

  function addSegment(seg) {
    const stick = atBottom();
    segments.push(seg);
    const box = $('segments');
    box.appendChild(segNode(seg));
    if (segments.length > KEEP_SEGMENTS + 100) {
      segments.splice(0, 100);
      for (let i = 0; i < 100 && box.firstChild; i++) box.removeChild(box.firstChild);
    }
    updateEmpty();
    keepPosition(stick);
  }

  function renderAll() {
    const box = $('segments');
    box.textContent = '';
    for (const s of segments) box.appendChild(segNode(s));
    updateEmpty();
    feed.scrollTop = feed.scrollHeight;
  }

  function renderLive() {
    const stick = atBottom();
    const box = $('live');
    box.hidden = !live.en;
    box.firstElementChild.textContent = live.ko;
    box.lastElementChild.textContent = live.en;
    updateEmpty();
    keepPosition(stick);
  }

  let persistTimer = null;
  function persistNow() {
    clearTimeout(persistTimer);
    const keep = segments.slice(-KEEP_SEGMENTS).map(({ en, ko, divider, t }) => ({ en, ko, divider, t }));
    save(LS.segs, JSON.stringify(keep));
  }

  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 400);
  }

  function restore() {
    let stored = [];
    try {
      stored = JSON.parse(load(LS.segs, '[]'));
    } catch (e) {
      /* corrupted; start empty */
    }
    segments = Array.isArray(stored) ? stored : [];
    // A translation still in flight when the page was closed never arrived.
    for (const s of segments) if (!s.divider && s.en && !s.ko) s.failed = true;
    renderAll();
  }

  // New talk or meeting: empty the feed while listening goes on. The notice undoes it for a few seconds.
  function clearFeed() {
    if (!segments.length) return;
    const old = segments;
    segments = [];
    renderAll();
    persistNow();
    notice('자막을 지웠어요 · 여기를 탭하면 되돌려요', 'info', 8000, () => {
      segments = old.concat(segments);
      renderAll();
      persistNow();
    });
  }

  // The whole feed as plain text: Korean, then the English it came from.
  function transcript() {
    const parts = ['LiveCaption · ' + stamp(segments[0].t)];
    segments.forEach((s, i) => {
      if (s.divider) {
        if (i) parts.push('── ' + s.divider + ' ──');
      } else {
        parts.push([s.ko, s.en].filter(Boolean).join('\n'));
      }
    });
    return parts.join('\n\n');
  }

  async function share() {
    if (!segments.length) return;
    const text = transcript();
    if (navigator.share) {
      try {
        await navigator.share({ text });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return; // share sheet closed
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      notice('자막 전체를 복사했어요 · 카톡 등에 붙여넣으세요', 'info', 4000);
    } catch (e) {
      notice('공유할 수 없어요', 'warn', 4000);
    }
  }

  // ─── transcripts ───

  function onPartial(text) {
    const words = text.split(/\s+/).filter(Boolean);
    // Lectures rarely pause long enough for a VAD commit, so hand over finished sentences as soon as they are stable.
    let cut = live.done;
    for (let i = live.done; i < words.length - STABLE_WORDS; i++) {
      if (endsSentence(words[i])) cut = i + 1;
    }
    if (cut > live.done) {
      const finished = join(held, words.slice(live.done, cut).join(' '));
      held = '';
      live = newLive(cut); // also orphans any provisional translation of the old remainder
      emitSegment(finished);
    }
    live.en = join(held, words.slice(live.done).join(' '));
    renderLive();
    maybeProvisional();
  }

  // Long sentence still being spoken: show a provisional translation of what is there so far.
  function maybeProvisional() {
    const L = live;
    const words = L.en ? L.en.split(' ').length : 0;
    if (
      L.busy ||
      isKorean(L.en) ||
      words < PROVISIONAL_MIN_WORDS ||
      words - L.words < PROVISIONAL_STEP_WORDS ||
      Date.now() - L.at < PROVISIONAL_GAP_MS
    ) {
      return;
    }
    L.busy = true;
    L.words = words;
    L.at = Date.now();
    translate(L.en, recentContext(segments.length)).then((ko) => {
      L.busy = false;
      if (L === live && ko) {
        live.ko = ko;
        renderLive();
      }
    });
  }

  function endsSentence(w) {
    return SENTENCE_END.test(w) && !ABBREV.test(w) && !TRAILING_OFF.test(w);
  }

  function join(a, b) {
    return a && b ? a + ' ' + b : a || b;
  }

  // Server closed a segment: the words not already handed over as sentences become the last piece.
  // A speaker who pauses mid-sentence ("trying to become the person...") gets a VAD commit too; that
  // fragment is held and joined to the next one so the sentence is shown and translated whole.
  function commitText(text) {
    const words = (text || '').split(/\s+/).filter(Boolean);
    const rest = words.slice(live.done).join(' ');
    const all = join(held, rest);
    const last = all.split(' ').pop() || '';
    if (rest && !isKorean(all) && !endsSentence(last) && all.split(' ').length < HOLD_MAX_WORDS) {
      const ko = live.ko;
      held = all;
      heldAt = Date.now();
      live = newLive();
      live.en = all;
      live.ko = ko;
      renderLive();
      return;
    }
    finishLive(all);
  }

  // Called every second: a held fragment nobody continued is shown as it is.
  function holdCheck() {
    if (held && live.en === held && Date.now() - heldAt > HOLD_MS) flushLive();
  }

  function flushLive() {
    if (live.en) finishLive(live.en);
    held = '';
  }

  function finishLive(rest) {
    const placeholder = live.ko;
    held = '';
    live = newLive();
    renderLive();
    emitSegment(rest, placeholder);
  }

  function emitSegment(text, placeholder = '') {
    text = text.trim();
    if (!text) return;
    const korean = isKorean(text);
    const seg = { en: korean ? '' : text, ko: korean ? text : '', ph: placeholder, t: Date.now() };
    addSegment(seg);
    if (!korean) translateSeg(seg);
    persist();
  }

  // English of the two sentences before index i, to disambiguate fragments.
  function recentContext(i) {
    return segments
      .slice(Math.max(0, i - 4), i)
      .map((s) => s.en)
      .filter(Boolean)
      .slice(-2);
  }

  async function translateSeg(seg) {
    const i = segments.indexOf(seg);
    if (i < 0) return; // history was cleared or trimmed meanwhile
    seg.failed = false;
    fillSeg(seg);
    const ko = await translate(seg.en, recentContext(i));
    seg.ko = ko;
    seg.failed = !ko;
    fillSeg(seg);
    persist();
  }

  // ─── translation ───

  function fetchTimeout(url, opts, ms) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    return fetch(url, { ...opts, signal: ac.signal }).finally(() => clearTimeout(t));
  }

  async function translate(text, context) {
    const key = gmKey();
    if (!key) {
      setEngine('google', 'Gemini 키 없음');
    } else if (Date.now() >= gmOffUntil) {
      try {
        const ko = await gemini(text, context, key);
        gmTimeouts = 0;
        setEngine('gemini');
        return ko;
      } catch (e) {
        if (e.name === 'AbortError') {
          if (++gmTimeouts >= 2) {
            gmOffUntil = Date.now() + 2 * 60e3;
            gmTimeouts = 0;
          }
          setEngine('google', 'Gemini 응답 지연');
        } else {
          // Key, credit, or model problems will not fix themselves within a meeting.
          if (e.status && e.status < 500 && e.status !== 429) gmOffUntil = Date.now() + 10 * 60e3;
          setEngine('google', e.message);
        }
      }
    }
    try {
      return await google(text);
    } catch (e) {
      setEngine('error', e.message);
      return '';
    }
  }

  async function gemini(text, context, key) {
    const terms = termList().join(', ');
    const sys = [
      'You are a live interpreter for a Korean researcher listening to spoken English (Zoom meetings, conference talks, Q&A).',
      'Translate the given speech-recognition text into natural, concise Korean in polite spoken style (존댓말).',
      'Output ONLY the Korean translation: no quotes, notes, alternatives, or romanization.',
      'The text may be an unfinished sentence or contain recognition errors. Translate the intended meaning of what is there; do not complete it.',
      'Keep acronyms, model and software names, chemical formulas, and numbers as written. For technical terms use the Korean wording researchers actually use, keeping the English term where that is the norm.',
      terms ? 'Domain terms that may appear: ' + terms + '.' : '',
    ]
      .filter(Boolean)
      .join('\n');
    const prompt =
      (context.length ? 'Earlier sentences (context only, do not translate):\n' + context.join('\n') + '\n\n' : '') +
      'Translate:\n' +
      text;

    const res = await fetchTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(gmModel())}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sys }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
        }),
      },
      4000
    );
    if (!res.ok) {
      const label =
        { 400: '요청 오류', 401: '키 오류', 402: '크레딧 소진', 403: '키 권한 없음', 404: '모델 이름 오류', 429: '한도 초과' }[
          res.status
        ] || '오류';
      const err = new Error(`Gemini ${label} (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const d = await res.json();
    const out = (d.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('')
      .trim();
    if (!out) throw new Error('Gemini 빈 응답');
    return out;
  }

  async function google(text) {
    const res = await fetchTimeout(
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ko&dt=t&q=' + encodeURIComponent(text),
      {},
      5000
    );
    if (!res.ok) throw new Error('Google 번역 오류 (' + res.status + ')');
    const d = await res.json();
    return (d[0] || [])
      .map((x) => x[0])
      .join('')
      .trim();
  }

  // ─── speech-to-text socket ───

  function lastEnglishTail() {
    for (let i = segments.length - 1; i >= 0; i--) {
      const en = segments[i].en;
      if (en) return en.length <= 50 ? en : en.slice(-50).replace(/^\S*\s/, '');
    }
    return '';
  }

  async function connect() {
    clearTimeout(reconnectTimer);
    const gen = ++connGen;
    if (!running) return;
    let token;
    try {
      const res = await fetchTimeout(TOKEN_URL, { method: 'POST', headers: { 'xi-api-key': elKey() } }, 8000);
      if (gen !== connGen) return;
      if (res.status === 401 || res.status === 403) {
        fail(`ElevenLabs 키가 거부됐어요 (${res.status}). 설정에서 키를 확인하세요.`);
        return;
      }
      if (!res.ok) throw new Error('token ' + res.status);
      token = (await res.json()).token;
      if (!token) throw new Error('no token');
    } catch (e) {
      if (gen === connGen) retry();
      return;
    }
    if (gen !== connGen || !running) return;

    const p = new URLSearchParams({
      model_id: 'scribe_v3_live',  // 2026-11-22: v2 realtime -> v3 Live (same price, fewer errors)
      token,
      audio_format: 'pcm_16000',
      language_code: 'en',
      commit_strategy: 'vad',
      vad_silence_threshold_secs: String(VAD_SILENCE_SECS),
    });
    termsDirty = false;
    for (const t of sttTerms()) p.append('keyterms', t);

    const sock = new WebSocket(STT_URL + '?' + p);
    ws = sock;
    // A handshake the network swallows can hang for a minute before onclose.
    const openTimer = setTimeout(() => {
      if (ws === sock && sock.readyState === WebSocket.CONNECTING) recycle();
    }, 8000);
    sock.onopen = () => {
      clearTimeout(openTimer);
      if (ws !== sock) return;
      const q = queue;
      queue = [];
      for (const b64 of q) sendChunk(b64);
    };
    sock.onmessage = (ev) => {
      if (ws === sock) onMessage(JSON.parse(ev.data));
    };
    sock.onclose = () => {
      clearTimeout(openTimer);
      if (ws !== sock) return;
      ws = null;
      flushLive();
      if (running) {
        prevText = lastEnglishTail();
        if (gate.open) retry();
        else goIdle(); // nothing to send; the next speech reconnects
      }
    };
  }

  // Long silence: close the socket so an open-but-unused session costs nothing, and say so.
  function idleCheck() {
    if (!running || gate.open || idle || Date.now() - gate.quietAt < IDLE_CLOSE_MS) return;
    const sock = ws;
    ws = null;
    if (sock) {
      try {
        sock.close();
      } catch (e) {
        /* already closed */
      }
    }
    flushLive();
    prevText = lastEnglishTail();
    goIdle();
  }

  function goIdle() {
    idle = true;
    connGen++; // drop a connect still in flight
    clearTimeout(reconnectTimer);
    queue = [];
    setStatus('quiet', '조용함');
  }

  function wake() {
    if (!idle) return;
    idle = false;
    reconnectDelay = 500;
    connect(); // queued speech goes out once it opens
  }

  function retry() {
    if (!running) return;
    failures++;
    setStatus('connecting', '재연결 중');
    if (failures >= 4) notice('연결이 계속 끊겨요 · 와이파이나 데이터 연결을 확인하세요');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  }

  // Drop the current socket and connect again: stale after backgrounding, stuck handshake, or backed-up sends.
  // planned=true (session rollover) reconnects at once and keeps the status as is: nothing went wrong.
  function recycle(planned = false) {
    const sock = ws;
    if (!sock || !running) return;
    ws = null;
    try {
      sock.close();
    } catch (e) {
      /* already closed */
    }
    flushLive();
    prevText = lastEnglishTail();
    reconnectDelay = 500;
    if (planned) connect();
    else retry();
  }

  function onMessage(d) {
    switch (d.message_type) {
      case 'session_started':
        sessionAt = Date.now();
        if (failures >= 4) notice('');
        failures = 0;
        reconnectDelay = 500;
        setStatus('live', '듣는 중');
        break;
      case 'partial_transcript':
        onPartial(d.text || '');
        break;
      case 'committed_transcript':
        commitText(d.text);
        // Just after a commit nothing is pending, so a fresh session here cuts no sentence in half.
        if (!held && (Date.now() - sessionAt > rolloverMs || termsDirty)) recycle(true);
        break;
      case 'auth_error':
        fail('ElevenLabs 인증 오류: ' + d.error);
        break;
      case 'quota_exceeded':
        fail('ElevenLabs 사용 한도를 넘었어요: ' + d.error);
        break;
      case 'unaccepted_terms':
        fail('ElevenLabs 약관 동의가 필요해요: ' + d.error);
        break;
      case 'invalid_request':
        fail('음성 인식 요청 오류: ' + d.error);
        break;
      default:
        // Transient errors close the socket; onclose reconnects.
        if (d.error) console.warn(d.message_type, d.error);
    }
  }

  function sendChunk(b64) {
    const msg = { message_type: 'input_audio_chunk', audio_base_64: b64, commit: false, sample_rate: 16000 };
    if (prevText) {
      msg.previous_text = prevText; // only allowed on a session's first chunk
      prevText = '';
    }
    try {
      ws.send(JSON.stringify(msg));
    } catch (e) {
      /* socket closing; onclose handles it */
    }
  }

  function toBase64(buf) {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function rms(buf) {
    const a = new Int16Array(buf);
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    return Math.sqrt(s / a.length) / 32768;
  }

  function onAudio(buf) {
    lastChunkAt = Date.now();
    const g = gate;
    const r = rms(buf);
    g.hist.push(r);
    if (g.hist.length > GATE_FLOOR_CHUNKS) g.hist.shift();
    const speech = r > Math.max(GATE_MIN_RMS, Math.min(...g.hist) * GATE_RATIO);
    if (speech) {
      if (!g.open) {
        g.open = true;
        const pre = g.pre;
        g.pre = [];
        wake();
        for (const p of pre) sendAudio(p);
      }
      g.quiet = 0;
    } else if (g.open && ++g.quiet >= GATE_HANG) {
      g.open = false;
      g.quietAt = Date.now();
    }
    if (!g.open) {
      g.pre.push(buf);
      if (g.pre.length > GATE_PREROLL) g.pre.shift();
      return;
    }
    sendAudio(buf);
  }

  function sendAudio(buf) {
    sentChunks++;
    const b64 = toBase64(buf);
    if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_BUFFERED) recycle();
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendChunk(b64);
    } else {
      queue.push(b64); // speech during (re)connect or wake-up is sent once the socket opens
      if (queue.length > QUEUE_MAX) queue.shift();
    }
  }

  // ─── microphone ───

  async function startAudio(ctx, my) {
    // ?src=pc → PC에서 나는 소리 전부(Chrome 화면 공유 창에서 '시스템 오디오도 공유' 체크). 장치 설정은 안 건드린다.
    const pcAudio = new URLSearchParams(location.search).get('src') === 'pc';
    const stream = pcAudio
      ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: 'include' })
      : await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
        });
    if (pcAudio && !stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("공유 창에서 '시스템 오디오도 공유'를 켜야 합니다");
    }
    try {
      if (my !== session) throw new Error('stale');
      await ctx.audioWorklet.addModule('worklet.js');
      if (my !== session) throw new Error('stale');
      const node = new AudioWorkletNode(ctx, 'pcm16k');
      node.port.onmessage = (e) => {
        if (my === session) onAudio(e.data);
      };
      ctx.createMediaStreamSource(stream).connect(node);
      node.connect(ctx.destination); // keeps the node pulled on every browser; it outputs silence
      ctx.resume().catch(() => {}); // not fatal: the watchdog notices if audio never flows
      audio = { ctx, stream, node };
      watchTrack(stream.getAudioTracks()[0], my);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      throw e;
    }
  }

  // A call, Siri, or another app can mute the mic without ending it; the worklet then sends silence.
  function watchTrack(track, my) {
    if (!track) return;
    track.onended = () => {
      if (my === session) micLost();
    };
    track.onmute = () => {
      if (my !== session) return;
      setStatus('error', '마이크 막힘');
      notice('마이크가 잠시 막혔어요 (통화·다른 앱). 풀리면 자동으로 이어져요');
    };
    track.onunmute = () => {
      if (my !== session) return;
      notice('');
      if (ws && ws.readyState === WebSocket.OPEN) setStatus('live', '듣는 중');
    };
  }

  function stopAudio() {
    if (!audio) return;
    audio.stream.getTracks().forEach((t) => t.stop());
    audio.node.port.onmessage = null;
    audio.ctx.close().catch(() => {});
    audio = null;
  }

  // iOS stops audio when the screen locks or the app is backgrounded; a tap is needed to restart it.
  function watchdog() {
    if (!running || !audio) return;
    const silentFor = Date.now() - lastChunkAt;
    if (silentFor < 2500) return;
    if (audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
    if (silentFor > 6000) micLost();
  }

  function micLost() {
    stop();
    resumeOnTap = true;
    notice('마이크가 끊겼어요 · 화면을 탭하면 다시 들어요');
    setStatus('error', '끊김');
  }

  async function acquireWakeLock() {
    if (wakeLock || wakePending) return;
    if (!('wakeLock' in navigator)) {
      warnNoWakeLock();
      return;
    }
    wakePending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!running) {
        lock.release().catch(() => {});
        return;
      }
      wakeLock = lock;
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = null;
      });
    } catch (e) {
      if (document.visibilityState === 'visible') warnNoWakeLock();
    } finally {
      wakePending = false;
    }
  }

  function warnNoWakeLock() {
    notice(
      /iPhone|iPad|iPod/.test(navigator.userAgent)
        ? '화면 꺼짐 방지가 안 돼요 · 설정 > 디스플레이 및 밝기 > 자동 잠금을 "안 함"으로 두세요'
        : '화면 꺼짐 방지가 안 돼요 · 설정 > 디스플레이 > 화면 자동 꺼짐 시간을 가장 길게 두세요'
    );
  }

  function releaseWakeLock() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  // ─── start / stop ───

  async function start() {
    if (running) return;
    if (!elKey()) {
      openSettings();
      return;
    }
    // Create the audio context inside the tap so iOS lets it run.
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume().catch(() => {});

    const my = ++session;
    running = true;
    resumeOnTap = false;
    queue = [];
    prevText = '';
    failures = 0;
    reconnectDelay = 500;
    gate = newGate();
    held = '';
    sentChunks = 0;
    idle = false;
    live = newLive();
    notice('');
    const last = segments[segments.length - 1];
    if (last && !last.divider) {
      addSegment({ divider: stamp(Date.now()), t: Date.now() });
      persist();
    }
    setMainBtn();
    setStatus('connecting', '연결 중');
    updateEmpty();
    startedAt = Date.now();
    lastChunkAt = Date.now();
    clearInterval(tickTimer);
    tickTimer = setInterval(onTick, 1000);
    onTick();
    acquireWakeLock();

    connect();
    try {
      await startAudio(ctx, my);
    } catch (e) {
      ctx.close().catch(() => {});
      if (my !== session) return;
      fail(
        e.name === 'NotAllowedError'
          ? '마이크 권한이 필요해요. 브라우저 설정에서 이 사이트의 마이크를 허용해 주세요.'
          : '마이크를 열 수 없어요: ' + e.message
      );
    }
  }

  function stop() {
    if (!running) return;
    running = false;
    session++;
    connGen++;
    clearTimeout(reconnectTimer);
    clearInterval(tickTimer);
    $('timer').textContent = ''; // a frozen time next to "대기" reads like a countdown
    const sock = ws;
    ws = null;
    if (sock) {
      try {
        sock.close();
      } catch (e) {
        /* already closed */
      }
    }
    flushLive();
    persistNow();
    stopAudio();
    queue = [];
    releaseWakeLock();
    setMainBtn();
    setStatus('idle', '대기');
    updateEmpty();
  }

  function fail(msg) {
    stop();
    notice(msg);
    setStatus('error', '멈춤');
  }

  // ─── settings ───

  function updateTermsNote() {
    const all = $('terms')
      .value.split(/[,\n]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const long = all.filter((t) => t.length > 20);
    $('terms-note').textContent =
      (long.length ? `20자 넘는 용어(${long.length}개)는 번역에만 쓰이고 음성 인식 힌트에서는 빠져요. ` : '') +
      `연구 용어 ${BUILTIN_TERMS.length}개는 여기 안 보여도 뒤에 자동으로 붙어요.`;
  }

  function updateEngineNote() {
    let msg = '';
    if (!gmKey()) msg = 'Gemini 키가 없어서 Google 번역(무료)을 써요. 전문용어 번역은 Gemini가 더 정확해요.';
    else if (engine.name === 'google') msg = `지금은 Google 번역으로 대신하는 중 (${engine.reason}).`;
    else if (engine.name === 'gemini') msg = 'Gemini로 번역하는 중이에요.';
    $('engine-note').textContent = msg;
  }

  function openSettings() {
    $('el-key').value = elKey();
    $('gm-key').value = gmKey();
    $('gm-model').value = gmModel();
    $('terms').value = load(LS.terms, DEFAULT_TERMS);
    $('font').value = load(LS.scale, '1');
    updateTermsNote();
    updateEngineNote();
    $('settings').showModal();
  }

  $('settings')
    .querySelector('form')
    .addEventListener('submit', () => {
      const before = gmKey() + '|' + gmModel();
      let el = $('el-key').value.trim();
      let gm = $('gm-key').value.trim();
      // A setup link pasted into either key field fills both (home-screen apps on iOS don't share Safari's storage).
      const link = [el, gm].find((v) => /(^|[#&?])el=/.test(v));
      if (link) {
        const h = new URLSearchParams(link.slice(link.indexOf('#') + 1));
        el = h.get('el') || '';
        gm = h.get('gm') || (gm === link ? '' : gm);
      }
      save(LS.el, el);
      save(LS.gm, gm);
      save(LS.model, $('gm-model').value.trim() || DEFAULT_MODEL);
      if ($('terms').value !== load(LS.terms, DEFAULT_TERMS) && running) termsDirty = true;
      save(LS.terms, $('terms').value);
      save(LS.scale, $('font').value);
      if (gmKey() + '|' + gmModel() !== before) {
        gmOffUntil = 0; // give Gemini another chance with the new key or model
        setEngine('');
      }
      applyScale();
      updateEmpty();
    });

  $('terms').addEventListener('input', updateTermsNote);
  $('font').addEventListener('input', () => {
    document.documentElement.style.setProperty('--scale', $('font').value);
  });
  // Setup link: …/LiveCaption/#el=<ElevenLabs key>&gm=<Gemini key>. The hash never reaches the server.
  // Setup link: #el=<key>&gm=<key> saves keys; t=<term, term, ...> adds terms after the ones already saved.
  function importKeysFromHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (!h.get('el') && !h.get('gm') && !h.get('t')) return;
    if (h.get('el')) save(LS.el, h.get('el').trim());
    if (h.get('gm')) save(LS.gm, h.get('gm').trim());
    let added = 0;
    if (h.get('t')) {
      const have = termList();
      const seen = new Set(have.map((t) => t.toLowerCase()));
      const add = h.get('t').split(/[,\n]/).map((t) => t.trim()).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
      added = add.length;
      save(LS.terms, have.concat(add).join(', '));
    }
    history.replaceState(null, '', location.pathname + location.search);
    const keys = h.get('el') || h.get('gm');
    notice((keys ? 'API 키를 저장했어요' : '') + (keys && h.get('t') ? ' · ' : '') + (h.get('t') ? `전문용어 ${added}개를 추가했어요` : ''), 'info', 4000);
  }

  // ─── wiring ───

  $('main-btn').addEventListener('click', () => (running ? stop() : start()));
  $('settings-btn').addEventListener('click', openSettings);
  $('clear-btn').addEventListener('click', clearFeed);
  $('share-btn').addEventListener('click', share);
  $('notice').addEventListener('click', () => {
    const tap = noticeTap;
    notice('');
    if (tap) tap();
  });
  $('jump').addEventListener('click', () => {
    feed.scrollTop = feed.scrollHeight;
    $('jump').hidden = true;
  });
  feed.addEventListener('scroll', () => {
    if (atBottom()) $('jump').hidden = true;
  });
  // click (not pointerdown) counts as a user activation that lets iOS start audio; scrolling doesn't fire it.
  document.addEventListener('click', (e) => {
    if (!resumeOnTap || running || e.target.closest('#settings, #settings-btn, #main-btn, .side')) return;
    start();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      persistNow();
      return;
    }
    if (!running) return;
    acquireWakeLock();
    if (audio) {
      // Timers were frozen in the background; give the mic a moment to come back before the watchdog judges it.
      lastChunkAt = Math.max(lastChunkAt, Date.now() - 2000);
      audio.ctx.resume().catch(() => {});
    }
    // A socket that lived through a suspended page may be half-open: nothing errors, nothing arrives.
    if (hiddenAt && Date.now() - hiddenAt > 3000) recycle();
    hiddenAt = 0;
  });
  window.addEventListener('pagehide', persistNow);
  window.addEventListener('online', () => {
    if (!running) return;
    if (ws) recycle();
    else connect();
  });

  importKeysFromHash();
  window.addEventListener('hashchange', importKeysFromHash); // link opened while the app is already showing
  applyScale();
  restore();
  setMainBtn();

  // Test hooks: drop the socket to exercise reconnection; shorten the session rollover.
  window.__lc = {
    dropSocket: () => ws && ws.close(),
    setRollover: (ms) => (rolloverMs = ms),
    stats: () => ({ sentChunks, idle, gateOpen: gate.open }),
    feed: (m) => onMessage(m), // tests: play server messages without a socket
  };
})();
