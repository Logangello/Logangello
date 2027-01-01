const $ = id => document.getElementById(id);
const RATE = 44100;
const MAX = 29;          // iOS refuses ringtones of 30 s or more; MP3 padding needs headroom
const MIN = 1;
const VIEW = 60;         // most seconds shown in the main waveform
const PART = 300, STEP = PART - 30; // long videos are decoded in overlapping parts to save memory

let buf = null;          // decoded audio for the current part
let offset = 0;          // where that part begins in the video
let sel = { s: 0, e: 1 }, view = 0;
let want = 1;            // the end the user asked for, restored if a speed change had to shorten the clip
let source = null;       // { track, start, end } of the chosen file
let peaks = [], job = 0;
let ready = null;        // finished File, kept until a setting changes

/* ---------- reading the video ---------- */

let mbLib;
const mediabunny = () => mbLib ??= import('./vendor/mediabunny.min.mjs').catch(e => { mbLib = null; throw e; });

class UserError extends Error {}

async function openFile(file) {
  const m = await mediabunny();
  const input = new m.Input({ source: new m.BlobSource(file), formats: m.ALL_FORMATS });
  let tracks;
  try { tracks = await input.getAudioTracks(); }
  catch { throw new UserError("That file couldn't be read as a video. Try another one."); }
  if (!tracks.length) throw new UserError('That video has no sound in it. Try a different one, or record your screen again with the sound on.');
  // Newer iPhones add a second, spatial track that browsers can't read, so use the first readable one.
  for (const track of tracks) {
    const codec = await track.getCodec();
    if (!codec) continue;
    const first = await new m.EncodedPacketSink(track).getFirstPacket();
    if (first) return { track, codec, start: Math.max(0, first.timestamp), end: await track.computeDuration() };
  }
  throw new UserError("The sound in that video is in a format this app can't read.");
}

// Copies just the sound out of the video, so a huge recording never has to fit in memory.
async function decodePart(src, from, to) {
  const m = await mediabunny();
  const pcm = src.codec.startsWith('pcm') || src.codec === 'ulaw' || src.codec === 'alaw';
  const target = new m.BufferTarget();
  const out = new m.Output({ target, format: pcm ? new m.WavOutputFormat() : new m.Mp4OutputFormat() });
  const audio = new m.EncodedAudioPacketSource(src.codec);
  out.addAudioTrack(audio);
  await out.start();
  const sink = new m.EncodedPacketSink(src.track);
  const first = await sink.getPacket(from) ?? await sink.getFirstPacket();
  const meta = { decoderConfig: await src.track.getDecoderConfig() };
  for await (const p of sink.packets(first)) {
    if (p.timestamp >= to) break;
    await audio.add(new m.EncodedPacket(p.data, p.type, Math.max(0, p.timestamp - first.timestamp), p.duration), meta);
  }
  await out.finalize();
  return new OfflineAudioContext(1, 1, RATE).decodeAudioData(target.buffer);
}

async function loadPart(from) {
  const id = ++job;
  stop();
  busy(true);
  say('Getting the sound from your video…');
  try {
    const b = await decodePart(source, from, Math.min(source.end, from + PART));
    if (id !== job) return;
    if (b.duration < MIN) throw new UserError('That video is too short. Choose one that lasts at least a second.');
    setBuffer(b, from);
    say(loudest(b) < 0.002
      ? 'This part is silent. Some apps block their sound from screen recordings.'
      : 'Ready. Drag the handles to pick your ringtone.');
  } finally { if (id === job) busy(false); }
}

async function choose(file) {
  const id = ++job;
  stop();
  busy(true);
  say('Opening your video…');
  try {
    const src = await openFile(file);
    if (id !== job) return;
    const parts = [];
    for (let t = src.start; ; t += STEP) { parts.push(t); if (t + PART >= src.end) break; }
    source = src;
    await loadPart(src.start);
    $('part').replaceChildren(...parts.map(t => new Option(`${clock(t)} to ${clock(Math.min(src.end, t + PART))}`, t)));
    $('partRow').hidden = parts.length < 2;
    $('name').value = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
  } catch (e) { fail(e); }
  finally { if (job <= id + 1) busy(false); }
}

function fail(e) {
  console.error(e);
  say(e instanceof UserError ? e.message : "The sound in that video couldn't be read. Try another video.");
}

/* ---------- state ---------- */

function setBuffer(b, from) {
  buf = b; offset = from; ready = null; $('msg').textContent = '';
  const n = Math.ceil(b.duration * 20), step = b.length / n; // 20 bars of detail per second
  peaks = new Float32Array(n);
  for (let c = 0; c < b.numberOfChannels; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < n; i++)
      for (let j = i * step | 0, end = Math.min(b.length, (i + 1) * step | 0); j < end; j += 4)
        if (Math.abs(d[j]) > peaks[i]) peaks[i] = Math.abs(d[j]);
  }
  const top = peaks.reduce((a, v) => Math.max(a, v), 0) || 1;
  // Begin at the first real sound rather than in dead air.
  let s = Math.max(0, peaks.findIndex(v => v > top * 0.08) / 20 - 0.05);
  if (b.duration - s < minSel()) s = 0;
  sel = { s, e: Math.min(b.duration, s + maxSel()) }; want = sel.e;
  view = 0; follow(); draw();
}

const loudest = () => peaks.reduce((a, v) => Math.max(a, v), 0);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const speed = () => +$('speed').value;
// Limits are on the finished ringtone, so in video time they stretch with the speed.
const maxSel = () => MAX * speed();
const minSel = () => Math.min(buf.duration, MIN * speed());
// Zooms in at slow speeds, where the longest clip is only a few seconds of video.
const span = () => Math.min(VIEW, maxSel() * 2, buf.duration);
const clock = t => { t = Math.floor(t); const s = String(t % 60).padStart(2, '0'), m = Math.floor(t / 60);
  return m < 60 ? `${m}:${s}` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${s}`; };
const fine = t => { t = Math.round(t * 10); return `${clock(Math.floor(t / 10))}.${t % 10}`; };
const say = t => { $('status').textContent = t; };
const busy = on => { for (const id of ['play', 'save', 'part']) $(id).disabled = on; };

function follow() { // keep the selection on screen
  if (sel.s < view) view = sel.s - 2;
  if (sel.e > view + span()) view = sel.e - span() + 2;
  view = clamp(view, 0, buf.duration - span());
}
function change() { ready = null; $('msg').textContent = ''; stop(); draw(); }

// Moving one edge past the limit pulls the other one along.
function setStart(t) {
  sel.s = clamp(t, 0, buf.duration - minSel());
  sel.e = want = clamp(sel.e, sel.s + minSel(), Math.min(buf.duration, sel.s + maxSel())); change();
}
function setEnd(t) {
  sel.e = want = clamp(t, minSel(), buf.duration);
  sel.s = clamp(sel.s, Math.max(0, sel.e - maxSel()), sel.e - minSel()); change();
}
function moveTo(s) {
  const l = sel.e - sel.s;
  sel.s = clamp(s, 0, buf.duration - l); sel.e = want = sel.s + l; change();
}

/* ---------- drawing ---------- */

function bars(cv, a, b, gap) {
  const w = cv.clientWidth, h = cv.clientHeight, r = window.devicePixelRatio || 1;
  if (!w) return null;
  cv.width = w * r; cv.height = h * r;
  const g = cv.getContext('2d'); g.scale(r, r);
  const top = loudest() || 1, n = Math.floor(w / gap);
  const x = t => (t - a) / (b - a) * w;
  g.fillStyle = '#ffffff40'; g.fillRect(x(sel.s), 0, x(sel.e) - x(sel.s), h);
  for (let i = 0; i < n; i++) {
    const t0 = a + (b - a) * i / n, t1 = a + (b - a) * (i + 1) / n;
    let p = 0;
    for (let k = Math.floor(t0 * 20); k <= Math.floor(t1 * 20) && k < peaks.length; k++) p = Math.max(p, peaks[k]);
    const bh = Math.max(3, p / top * (h - 12)), mid = (t0 + t1) / 2;
    g.fillStyle = mid >= sel.s && mid <= sel.e ? '#fff' : '#a83420';
    g.fillRect(i * gap, (h - bh) / 2, gap * 0.62, bh);
  }
  return { g, x, w, h };
}

function draw() {
  if (!buf) return;
  const o = $('over'); o.hidden = buf.duration <= span();
  if (!o.hidden) {
    const v = bars(o, 0, buf.duration, 3);
    if (v) { v.g.strokeStyle = '#2a0a12'; v.g.lineWidth = 2; v.g.strokeRect(v.x(view) + 1, 1, v.x(view + span()) - v.x(view) - 2, v.h - 2); }
  }
  const v = bars($('wave'), view, view + span(), 6);
  if (v && playing) { v.g.fillStyle = '#2a0a12'; v.g.fillRect(v.x(sel.s + player.currentTime * speed()) - 1, 0, 3, v.h); }
  const pc = t => (t - view) / span() * 100;
  for (const [id, t] of [['hs', sel.s], ['he', sel.e]]) {
    const h = $(id); h.style.left = pc(t) + '%'; h.hidden = pc(t) < -0.01 || pc(t) > 100.01;
    h.setAttribute('aria-valuemin', 0); h.setAttribute('aria-valuemax', buf.duration.toFixed(1));
    h.setAttribute('aria-valuenow', t.toFixed(1)); h.setAttribute('aria-valuetext', fine(offset + t));
  }
  $('ts').textContent = fine(offset + sel.s); $('te').textContent = fine(offset + sel.e);
  const secs = (sel.e - sel.s) / speed(), l = secs.toFixed(1);
  $('len').textContent = secs >= MAX - 0.05 ? `${l} seconds, the longest allowed` : `${l} seconds`;
}

/* ---------- touch and keyboard ---------- */

function drag(el, onStart) {
  el.addEventListener('pointerdown', ev => {
    if (!buf) return;
    ev.stopPropagation();
    const w = $('wrap').clientWidth, x0 = ev.clientX, move = onStart(ev);
    el.setPointerCapture(ev.pointerId);
    const mv = e => { if (e.pointerId === ev.pointerId) move((e.clientX - x0) / w, e); };
    const up = () => { el.removeEventListener('pointermove', mv); follow(); draw(); };
    el.addEventListener('pointermove', mv);
    el.addEventListener('lostpointercapture', up, { once: true });
  });
}
drag($('hs'), () => { const t = sel.s; return d => setStart(clamp(t + d * span(), view, view + span())); });
drag($('he'), () => { const t = sel.e; return d => setEnd(clamp(t + d * span(), view, view + span())); });
drag($('wrap'), () => { const t = sel.s; return d => { moveTo(t + d * span()); follow(); draw(); }; });
drag($('over'), ev => {
  const go = e => { const r = $('over').getBoundingClientRect();
    moveTo((e.clientX - r.left) / r.width * buf.duration - (sel.e - sel.s) / 2);
    view = clamp((sel.s + sel.e - span()) / 2, 0, buf.duration - span()); draw(); };
  go(ev); return (_, e) => go(e);
});
function nudge(which, d) { if (!buf) return; which === 's' ? setStart(sel.s + d) : setEnd(sel.e + d); follow(); draw(); }
for (const [id, k] of [['hs', 's'], ['he', 'e']]) $(id).addEventListener('keydown', e => {
  const d = { ArrowLeft: -0.1, ArrowDown: -0.1, ArrowRight: 0.1, ArrowUp: 0.1, PageDown: -1, PageUp: 1 }[e.key];
  if (d) { e.preventDefault(); nudge(k, d); }
});
for (const b of document.querySelectorAll('[data-n]')) b.addEventListener('click', () => nudge(b.dataset.n[0], b.dataset.n[1] === '+' ? 0.1 : -0.1));

/* ---------- making the clip: preview and export share this ---------- */

// Changes the length without changing the pitch (WSOLA): overlaps short slices,
// sliding each one to where it best lines up with the sound before it.
function stretch(chans, rate, outLen) {
  const F = 2048, H = F / 2, SEEK = 600, n = chans[0].length;
  const mono = new Float32Array(n);
  for (const d of chans) for (let i = 0; i < n; i++) mono[i] += d[i];
  const win = Float32Array.from({ length: F }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / F));
  const out = chans.map(() => new Float32Array(outLen));
  const score = (p, q) => { // normalised likeness of the slices at p and q
    let xy = 0, yy = 1e-9;
    for (let i = 0; i < H; i += 4) { const y = mono[p + i] || 0; xy += (mono[q + i] || 0) * y; yy += y * y; }
    return xy / Math.sqrt(yy);
  };
  let prev = -H;
  for (let o = -H; o < outLen; o += H) {
    const ideal = Math.round((o + H) * rate) - H;
    let at = ideal;
    if (o >= 0) {
      const next = prev + H;
      let best = -Infinity;
      const tryAt = p => { const v = score(p, next); if (v > best) { best = v; at = p; } };
      for (let p = ideal - SEEK; p <= ideal + SEEK; p += 4) tryAt(p);
      const mid = at;
      for (let p = mid - 3; p <= mid + 3; p++) tryAt(p);
    }
    chans.forEach((d, c) => {
      for (let i = Math.max(0, -o), end = Math.min(F, outLen - o); i < end; i++) out[c][o + i] += (d[at + i] || 0) * win[i];
    });
    prev = at;
  }
  return out;
}
// Plain speed change: faster is higher, slower is deeper.
function resample(chans, rate, outLen) {
  const reach = Math.max(1, rate);  // average over skipped samples to avoid harshness
  return chans.map(d => Float32Array.from({ length: outLen }, (_, i) => {
    const x = i * rate; let sum = 0, w = 0;
    for (let k = Math.ceil(x - reach); k <= x + reach; k++) if (k >= 0 && k < d.length) { const g = 1 - Math.abs(k - x) / reach; sum += d[k] * g; w += g; }
    return w ? sum / w : 0;
  }));
}
// Turns down only the loudest moments, so extra volume doesn't crackle.
function limit(chans, ceiling) {
  const B = 64, W = 32, n = chans[0].length, m = Math.ceil(n / B);
  const need = new Float32Array(m).fill(1);
  for (const d of chans) for (let i = 0; i < n; i++) { const v = Math.abs(d[i]), b = i / B | 0; if (v * need[b] > ceiling) need[b] = ceiling / v; }
  const low = need.map((_, b) => { let v = 1; for (let k = Math.max(0, b - W - 1); k <= Math.min(m - 1, b + W + 1); k++) v = Math.min(v, need[k]); return v; });
  const g = low.map((_, b) => { let v = 0; for (let k = b - W; k <= b + W; k++) v += low[clamp(k, 0, m - 1)]; return v / (2 * W + 1); });
  for (const d of chans) for (let i = 0; i < n; i++) { const b = i / B | 0, f = i % B / B; d[i] *= g[b] * (1 - f) + g[Math.min(m - 1, b + 1)] * f; }
}

function render() {
  const a = Math.round(sel.s * RATE), len = Math.min(buf.length - a, Math.round((sel.e - sel.s) * RATE));
  const rate = speed(), n = Math.floor(len / rate);
  let chans = [];
  let top = 0;
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) {
    const d = buf.getChannelData(c).slice(a, a + len);
    for (const v of d) if (Math.abs(v) > top) top = Math.abs(v);
    chans.push(d);
  }
  const gain = $('loud').checked && top > 0.002 ? clamp(0.95 / top, 1, 8) : 1;
  if (rate !== 1) chans = ($('pitch').checked ? stretch : resample)(chans, rate, n);
  const level = gain * $('vol').value / 100;
  for (const d of chans) for (let i = 0; i < n; i++) d[i] *= level;
  limit(chans, 0.97);
  const tiny = 0.005 * RATE, long = Math.min(2 * RATE, n / 3); // tiny fades stop clicks at the cut
  const fi = $('fin').checked ? long : tiny, fo = $('fout').checked ? long : tiny;
  for (const d of chans) for (let i = 0; i < n; i++) d[i] *= Math.min(1, i / fi, (n - 1 - i) / fo);
  return chans;
}

// A media element, not Web Audio: an iPhone's silent switch mutes Web Audio.
const player = new Audio();
let playing = null;
function stop() {
  if (!playing) return;
  const p = playing; playing = null;
  player.pause(); cancelAnimationFrame(p.raf); URL.revokeObjectURL(p.url);
  $('play').textContent = 'Play'; draw();
}
function wav(chans) {
  const c = chans.length, n = chans[0].length, v = new DataView(new ArrayBuffer(44 + n * c * 2));
  const text = (at, t) => { for (let i = 0; i < 4; i++) v.setUint8(at + i, t.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, 36 + n * c * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, c, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * c * 2, true); v.setUint16(32, c * 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, n * c * 2, true);
  for (let i = 0, at = 44; i < n; i++) for (const d of chans) { v.setInt16(at, clamp(d[i], -1, 1) * 32767, true); at += 2; }
  return new Blob([v], { type: 'audio/wav' });
}
player.addEventListener('ended', stop);
$('play').addEventListener('click', () => {
  if (playing) return stop();
  if (!buf) return;
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  const me = playing = { url: URL.createObjectURL(wav(render())) };
  player.src = me.url;
  $('msg').textContent = '';
  $('play').textContent = 'Stop';
  // Must run inside the tap itself, or iOS blocks it.
  player.play().catch(e => {
    if (playing !== me) return;
    console.error(e); stop();
    $('len').textContent = "Your phone blocked the sound. Tap Play again.";
  });
  const tick = () => { if (playing === me) { draw(); me.raf = requestAnimationFrame(tick); } };
  tick();
});

async function encode() {
  const chans = render().map(d => Int16Array.from(d, v => clamp(v, -1, 1) * 32767));
  const enc = new lamejs.Mp3Encoder(chans.length, RATE, 192), out = [];
  for (let i = 0, k = 0; i < chans[0].length; i += 1152, k++) {
    out.push(new Uint8Array(enc.encodeBuffer(...chans.map(d => d.subarray(i, i + 1152)))));
    if (k % 100 === 99) await new Promise(r => setTimeout(r));
  }
  out.push(new Uint8Array(enc.flush()));
  const name = $('name').value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Ringtone';
  return new File(out, name + '.mp3', { type: 'audio/mpeg' });
}

/* ---------- saving ---------- */

let downloads = null; // set only when this page is opened inside Claude
window.claude?.use?.('downloads').then(d => { downloads = d; }, () => {});

const SAVED = 'Saved. Follow the steps below to set it as your ringtone.';
async function deliver(file) {
  if (window.claude?.use) {
    if (!downloads) return "Saving isn't available here yet. Wait a moment, then try again.";
    await downloads.save({ filename: file.name, data: file });
    return SAVED;
  }
  if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); return SAVED; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return SAVED;
}
$('save').addEventListener('click', async () => {
  if (!buf) return;
  stop(); $('save').disabled = true;
  try {
    if (!ready) { $('msg').textContent = 'Making your ringtone…'; ready = await encode(); }
    $('msg').textContent = await deliver(ready);
  } catch (e) {
    const why = e?.name === 'AbortError' || e?.code === 'declined' ? 'Not saved. Tap Save ringtone when you want it.'
      : e?.name === 'NotAllowedError' ? 'Your ringtone is ready. Tap Save ringtone once more.'
      : e?.code === 'host_unavailable' ? "This app can't save files. Open the page in your browser instead."
      : "Saving didn't work. Try again.";
    $('msg').textContent = why;
    if (why.startsWith('Saving')) console.error(e);
  } finally { $('save').disabled = false; }
});

/* ---------- start ---------- */

$('file').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) choose(f); });
$('part').addEventListener('change', e => loadPart(+e.target.value).catch(fail));
function sliders() {
  $('speedOut').textContent = speed() === 1 ? 'Normal' : `${speed()}× (${speed() > 1 ? 'faster' : 'slower'})`;
  $('volOut').textContent = $('vol').value + '%';
  $('speed').setAttribute('aria-valuetext', $('speedOut').textContent);
  $('vol').setAttribute('aria-valuetext', $('volOut').textContent);
}
$('speed').addEventListener('input', () => {
  sel.e = clamp(want, sel.s + minSel(), sel.s + maxSel());
  if (sel.e > buf.duration) { sel.e = buf.duration; sel.s = Math.max(0, Math.min(sel.s, sel.e - minSel())); }
  sliders(); change(); follow(); draw();
});
$('vol').addEventListener('input', () => { sliders(); change(); });
for (const [id, v] of [['speed', 1], ['vol', 100]]) $(id + 'Reset').addEventListener('click', () => { $(id).value = v; $(id).dispatchEvent(new Event('input')); });
sliders();
for (const id of ['pitch', 'fin', 'fout', 'loud', 'name']) $(id).addEventListener('input', () => { ready = null; $('msg').textContent = ''; if (id !== 'name') stop(); });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) choose(f); });
new ResizeObserver(draw).observe($('wrap'));

function sample() { // a short marimba tune, so the editor works before a video is chosen
  const notes = [0, 7, 12, 16, 12, 7, 4, 7, 5, 9, 12, 17, 16, 12, 7, 2], beat = 0.22, n = Math.round(RATE * 12);
  const b = new AudioBuffer({ length: n, sampleRate: RATE, numberOfChannels: 1 }), d = b.getChannelData(0);
  for (let k = 0; k * beat < 11; k++) {
    if (k % 16 === 15) continue;
    const f = 392 * 2 ** (notes[k % 16] / 12), at = Math.round(k * beat * RATE), v = k % 4 ? 0.22 : 0.38;
    for (let i = 0; i < RATE && at + i < n; i++) {
      const t = i / RATE;
      d[at + i] += v * Math.min(1, t * 400) * Math.exp(-t * 7) * (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.exp(-t * 20) * Math.sin(8 * Math.PI * f * t));
    }
  }
  return b;
}
setBuffer(sample(), 0);

// Lets the Home Screen version open without a connection.
if (!window.claude && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
