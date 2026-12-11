// La URL del túnel cambia cada vez que reinicias cloudflared en Colab.
// Se pega en el campo de arriba y se guarda en el navegador.
let SERVER_URL = '';
try { SERVER_URL = (localStorage.getItem('colab_url') || '').trim().replace(/\/$/, ''); } catch (e) { /* almacenamiento bloqueado */ }
const CHUNK_MB = 40;       // el túnel gratuito rechaza peticiones > 100 MB: se sube por partes
const MAX_FILE_MB = 3000;  // límite razonable por archivo

const colabInput = document.getElementById('colabUrlInput');
if (colabInput) colabInput.value = SERVER_URL;

// Lee la respuesta como texto y luego intenta JSON, para mostrar errores reales
async function leerJSON(res) {
  const txt = await res.text();
  try { return JSON.parse(txt); }
  catch (e) {
    const resumen = txt.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`El servidor respondió HTTP ${res.status} y no JSON: ${resumen || '(vacío)'}`);
  }
}

let stemTimer = null;
function iniciarBarraStems() {
  const fill = document.getElementById("stemProgressFill");
  const label = document.getElementById("stemProgressLabel");
  if (!fill || !label) return;
  let pct = 5;
  fill.style.width = pct + "%";
  fill.style.background = "#38bdf8";
  label.style.color = "#38bdf8";
  label.textContent = "⏳ Separando voz con IA: " + pct + "%";
  clearInterval(stemTimer);
  stemTimer = setInterval(() => {
    if (pct < 92) {
      pct += Math.floor(Math.random() * 4) + 1;
      if (pct > 92) pct = 92;
      fill.style.width = pct + "%";
      label.textContent = "⏳ Separando voz con IA: " + pct + "%";
    }
  }, 1500);
}

function finalizarBarraStems(exito, msg) {
  clearInterval(stemTimer);
  const fill = document.getElementById("stemProgressFill");
  const label = document.getElementById("stemProgressLabel");
  if (!fill || !label) return;
  fill.style.width = exito ? "100%" : "0%";
  fill.style.background = exito ? "#22c55e" : "#ef4444";
  label.style.color = exito ? "#4ade80" : "#f87171";
  label.textContent = msg;
}


function barraSubida(pct, texto) {
  const fill = document.getElementById('stemProgressFill'), label = document.getElementById('stemProgressLabel');
  if (!fill || !label) return;
  clearInterval(stemTimer);
  fill.style.width = pct + '%'; fill.style.background = '#38bdf8';
  label.style.color = '#38bdf8'; label.textContent = texto;
}

// Sube el archivo en trozos y devuelve el task_id de la separación
async function subirPorPartes(file) {
  const tam = CHUNK_MB * 1024 * 1024;
  const total = Math.max(1, Math.ceil(file.size / tam));
  const uploadId = (crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(16).slice(2))).replace(/[^A-Za-z0-9-]/g, '');
  for (let i = 0; i < total; i++) {
    const trozo = file.slice(i * tam, Math.min(file.size, (i + 1) * tam));
    let ok = false, ultimoError;
    for (let intento = 1; intento <= 3 && !ok; intento++) {
      try {
        const fd = new FormData();
        fd.append('upload_id', uploadId); fd.append('index', i); fd.append('chunk', trozo, 'parte.bin');
        const res = await fetch(`${SERVER_URL}/chunk`, { method: 'POST', body: fd });
        const d = await leerJSON(res);
        if (!res.ok || d.error) throw new Error(d.error || `HTTP ${res.status}`);
        ok = true;
      } catch (e) {
        ultimoError = e;
        await new Promise(r => setTimeout(r, 1500 * intento));
      }
    }
    if (!ok) throw new Error(`Falló la subida de la parte ${i + 1}/${total}: ${ultimoError.message}`);
    const pct = Math.round(((i + 1) / total) * 100);
    statusText.textContent = `⏳ Subiendo a Colab: parte ${i + 1}/${total} (${pct}%)`;
    barraSubida(Math.round(pct * 0.4), `⬆️ Subiendo a Colab: ${pct}%`);
  }
  const res = await fetch(`${SERVER_URL}/finish`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: uploadId, total, filename: file.name })
  });
  const d = await leerJSON(res);
  if (!res.ok || d.error) throw new Error(d.error || `HTTP ${res.status}`);
  return d;
}

let audioCtx, lowFilter, midFilter, highFilter, analyser;
let masterGainA, masterGainB, cfGainA, cfGainB, instGainA, vocalGainA;
let bufInstA = null, bufVocalA = null, srcInstA = null, srcVocalA = null;
let playingA = false, startA = 0, offsetA = 0, stemModeA = false, vocalMuted = false;
let bufB = null, srcB = null, playingB = false, startB = 0, offsetB = 0;

const statusText = document.getElementById('statusText');
const jogA = document.getElementById('jogA'), jogB = document.getElementById('jogB');
const labelA = document.getElementById('labelA'), labelB = document.getElementById('labelB');
const playA = document.getElementById('playA'), stopA = document.getElementById('stopA');
const playB = document.getElementById('playB'), stopB = document.getElementById('stopB');
const vocalPanelA = document.getElementById('vocalPanelA'), vocalVol = document.getElementById('vocalVol');
const vocalPct = document.getElementById('vocalPct'), muteVocalBtn = document.getElementById('muteVocalBtn');

function initAudio() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    instGainA = audioCtx.createGain(); vocalGainA = audioCtx.createGain();
    masterGainA = audioCtx.createGain(); cfGainA = audioCtx.createGain();
    masterGainB = audioCtx.createGain(); cfGainB = audioCtx.createGain();
    lowFilter = audioCtx.createBiquadFilter(); lowFilter.type = 'lowshelf'; lowFilter.frequency.value = 250;
    midFilter = audioCtx.createBiquadFilter(); midFilter.type = 'peaking'; midFilter.frequency.value = 1000; midFilter.Q.value = 1;
    highFilter = audioCtx.createBiquadFilter(); highFilter.type = 'highshelf'; highFilter.frequency.value = 4000;
    analyser = audioCtx.createAnalyser(); analyser.fftSize = 256;
    instGainA.connect(masterGainA); vocalGainA.connect(masterGainA);
    masterGainA.connect(cfGainA); cfGainA.connect(lowFilter);
    masterGainB.connect(cfGainB); cfGainB.connect(lowFilter);
    lowFilter.connect(midFilter); midFilter.connect(highFilter);
    highFilter.connect(analyser); analyser.connect(audioCtx.destination);
    updateCrossfader(0.5); drawVisualizer();
  }
}

function drawVisualizer() {
  const canvas = document.getElementById('hzCanvas'), ctx = canvas.getContext('2d');
  const len = analyser.frequencyBinCount, freq = new Uint8Array(len), wave = new Uint8Array(len);
  function render() {
    requestAnimationFrame(render);
    analyser.getByteFrequencyData(freq); analyser.getByteTimeDomainData(wave);
    ctx.fillStyle = '#0a0d14'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const bw = (canvas.width / len) * 1.4; let x = 0;
    for (let i = 0; i < len; i++) {
      const bh = (freq[i] / 255) * canvas.height;
      const g = ctx.createLinearGradient(0, canvas.height, 0, 0);
      g.addColorStop(0, '#0284c7'); g.addColorStop(0.6, '#38bdf8'); g.addColorStop(1, '#f43f5e');
      ctx.fillStyle = g; ctx.fillRect(x, canvas.height - bh, bw - 2, bh); x += bw;
    }
    ctx.lineWidth = 2; ctx.strokeStyle = '#34d399'; ctx.beginPath();
    const sw = canvas.width / len; let wx = 0;
    for (let i = 0; i < len; i++) {
      const y = ((wave[i] / 128.0) * canvas.height) / 2;
      if (i === 0) ctx.moveTo(wx, y); else ctx.lineTo(wx, y); wx += sw;
    }
    ctx.stroke();
  }
  render();
}

async function fetchBuffer(url) {
  initAudio();
  const fullUrl = url.startsWith('http') ? url : `${SERVER_URL}${url}`;
  const r = await fetch(fullUrl);
  if (!r.ok) throw new Error(`Error descargando pista (${r.status})`);
  return await audioCtx.decodeAudioData(await r.arrayBuffer());
}

async function handleFileA(file) {
  if (!file) return;
  stopDeckA(); offsetA = 0; initAudio(); limpiarOnda('A');
  if (!document.getElementById('sepModeA').checked) {
    stemModeA = false; statusText.textContent = '⚡ Cargando en Deck A...';
    bufInstA = await audioCtx.decodeAudioData(await file.arrayBuffer()); bufVocalA = null; cargarOnda('A');
    vocalPanelA.classList.add('disabled-panel'); labelA.textContent = file.name.slice(0, 16);
    playA.disabled = false; stopA.disabled = false; statusText.textContent = `✅ Deck A listo: ${file.name}`;
  } else {
    stemModeA = true; playA.disabled = true; stopA.disabled = true;
    if (!SERVER_URL) {
      const m = 'Pega la URL de Colab (.trycloudflare.com) en el campo de arriba y presiona Enter';
      statusText.textContent = `❌ ${m}`; finalizarBarraStems(false, `❌ ${m}`); return;
    }
    if (file.size > MAX_FILE_MB * 1024 * 1024) {
      const m = `El archivo pesa ${(file.size / 1048576).toFixed(0)} MB y el máximo es ${MAX_FILE_MB} MB.`;
      statusText.textContent = `❌ ${m}`; finalizarBarraStems(false, `❌ ${m}`); return;
    }
    statusText.textContent = '⏳ Subiendo archivo a Colab...';
    barraSubida(0, '⬆️ Subiendo a Colab: 0%');
    try {
      const data = await subirPorPartes(file);
      statusText.textContent = '⏳ Archivo recibido, separando...';
      iniciarBarraStems();
      let resultado = null, fallos = 0;
      while (!resultado) {
        await new Promise(r => setTimeout(r, 3000));
        let stData;
        try {
          stData = await leerJSON(await fetch(`${SERVER_URL}/status/${data.task_id}`));
          fallos = 0;
        } catch (e) {
          if (++fallos >= 5) throw new Error('Se perdió la conexión con Colab: ' + e.message);
          continue;
        }
        if (stData.paso) statusText.textContent = '⏳ ' + stData.paso;
        if (stData.status === 'done') resultado = stData;
        else if (stData.status === 'error') throw new Error(stData.error);
      }
      statusText.textContent = '⏳ Descargando pistas separadas...';
      bufInstA = await fetchBuffer(resultado.inst_url);
      bufVocalA = await fetchBuffer(resultado.vocal_url);
      cargarOnda('A');
      vocalPanelA.classList.remove('disabled-panel'); labelA.textContent = file.name.slice(0, 16);
      playA.disabled = false; stopA.disabled = false; statusText.textContent = `✅ Deck A Stems listo: ${file.name}`;
      finalizarBarraStems(true, `✅ Voz separada al 100% (${file.name.slice(0, 18)})`);
    } catch (err) {
      const msg = err.message === 'Failed to fetch'
        ? 'No se pudo conectar con Colab. ¿Sigue activo el túnel? Pega la URL nueva arriba.'
        : err.message;
      statusText.textContent = `❌ Error: ${msg.split('\n')[0]}`;
      finalizarBarraStems(false, `❌ ${msg}`);
      console.error('Detalle del error:', err);
    }
  }
}

async function handleFileB(file) {
  if (!file) return;
  stopDeckB(); offsetB = 0; initAudio(); limpiarOnda('B');
  statusText.textContent = '⚡ Cargando en Deck B...';
  bufB = await audioCtx.decodeAudioData(await file.arrayBuffer()); cargarOnda('B'); labelB.textContent = file.name.slice(0, 16);
  playB.disabled = false; stopB.disabled = false; statusText.textContent = `✅ Deck B listo: ${file.name}`;
}

jogA.addEventListener('click', () => document.getElementById('fileA').click());
document.getElementById('fileA').addEventListener('change', (e) => handleFileA(e.target.files[0]));
jogA.addEventListener('dragover', (e) => { e.preventDefault(); jogA.classList.add('dragover'); });
jogA.addEventListener('dragleave', () => jogA.classList.remove('dragover'));
jogA.addEventListener('drop', (e) => { e.preventDefault(); jogA.classList.remove('dragover'); handleFileA(e.dataTransfer.files[0]); });

jogB.addEventListener('click', () => document.getElementById('fileB').click());
document.getElementById('fileB').addEventListener('change', (e) => handleFileB(e.target.files[0]));
jogB.addEventListener('dragover', (e) => { e.preventDefault(); jogB.classList.add('dragover'); });
jogB.addEventListener('dragleave', () => jogB.classList.remove('dragover'));
jogB.addEventListener('drop', (e) => { e.preventDefault(); jogB.classList.remove('dragover'); handleFileB(e.dataTransfer.files[0]); });

function startDeckA() {
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const now = audioCtx.currentTime;
  srcInstA = audioCtx.createBufferSource(); srcInstA.buffer = bufInstA; srcInstA.connect(instGainA); srcInstA.start(now, offsetA);
  if (stemModeA && bufVocalA) {
    srcVocalA = audioCtx.createBufferSource(); srcVocalA.buffer = bufVocalA; srcVocalA.connect(vocalGainA); srcVocalA.start(now, offsetA);
  }
  const sA = srcInstA; // al terminar la pista, vuelve al inicio
  sA.onended = () => { if (sA === srcInstA && playingA) { stopDeckA(); offsetA = 0; } };
  startA = now - offsetA; playingA = true; jogA.classList.add('spinning');
}

function stopDeckA() {
  if (srcInstA) { srcInstA.onended = null; try { srcInstA.stop(); srcInstA.disconnect(); } catch(e){} }
  if (srcVocalA) { try { srcVocalA.stop(); srcVocalA.disconnect(); } catch(e){} }
  playingA = false; jogA.classList.remove('spinning');
}

playA.addEventListener('click', () => {
  if (!playingA) startDeckA();
  else { offsetA = audioCtx.currentTime - startA; stopDeckA(); }
});
stopA.addEventListener('click', () => { stopDeckA(); offsetA = 0; });

function startDeckB() {
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const now = audioCtx.currentTime;
  srcB = audioCtx.createBufferSource(); srcB.buffer = bufB; srcB.connect(masterGainB); srcB.start(now, offsetB);
  const sB = srcB;
  sB.onended = () => { if (sB === srcB && playingB) { stopDeckB(); offsetB = 0; } };
  startB = now - offsetB; playingB = true; jogB.classList.add('spinning');
}

function stopDeckB() {
  if (srcB) { srcB.onended = null; try { srcB.stop(); srcB.disconnect(); } catch(e){} }
  playingB = false; jogB.classList.remove('spinning');
}

playB.addEventListener('click', () => {
  if (!playingB) startDeckB();
  else { offsetB = audioCtx.currentTime - startB; stopDeckB(); }
});
stopB.addEventListener('click', () => { stopDeckB(); offsetB = 0; });

function ajustarVolumen(deck, delta) {
  const slider = document.getElementById(deck === 'A' ? 'volA' : 'volB');
  const pctLabel = document.getElementById(deck === 'A' ? 'volPctA' : 'volPctB');

    const gainNode = deck === 'A' ? masterGainA : masterGainB;
  if (!slider) return;
  let nuevoVol = Math.max(0, Math.min(1, Math.round((parseFloat(slider.value) + delta) * 100) / 100));
  slider.value = nuevoVol;
  if (pctLabel) pctLabel.textContent = Math.round(nuevoVol * 100) + '%';
  if (gainNode && audioCtx) gainNode.gain.setTargetAtTime(nuevoVol, audioCtx.currentTime, 0.05);
}

document.getElementById('volA').addEventListener('input', (e) => {
  const v = parseFloat(e.target.value); document.getElementById('volPctA').textContent = Math.round(v * 100) + '%';
  if (masterGainA) masterGainA.gain.setTargetAtTime(v, audioCtx.currentTime, 0.05);
});
document.getElementById('volB').addEventListener('input', (e) => {
  const v = parseFloat(e.target.value); document.getElementById('volPctB').textContent = Math.round(v * 100) + '%';
  if (masterGainB) masterGainB.gain.setTargetAtTime(v, audioCtx.currentTime, 0.05);
});

function updateCrossfader(val) {
  if (cfGainA && cfGainB) {
    cfGainA.gain.value = Math.cos(val * 0.5 * Math.PI);
    cfGainB.gain.value = Math.cos((1.0 - val) * 0.5 * Math.PI);
  }
}
document.getElementById('crossfader').addEventListener('input', (e) => updateCrossfader(parseFloat(e.target.value)));

function setVocalLevel(level) {
  vocalMuted = (level === 0); vocalVol.value = level; vocalPct.textContent = Math.round(level * 100) + '%';
  muteVocalBtn.textContent = vocalMuted ? 'VOZ MUTED' : 'VOZ ON'; muteVocalBtn.classList.toggle('active', !vocalMuted);
  if (vocalGainA) vocalGainA.gain.setTargetAtTime(level, audioCtx.currentTime, 0.05);
}
vocalVol.addEventListener('input', () => {
  const v = parseFloat(vocalVol.value); vocalPct.textContent = Math.round(v * 100) + '%';
  if (!vocalMuted && vocalGainA) vocalGainA.gain.setTargetAtTime(v, audioCtx.currentTime, 0.05);
});
muteVocalBtn.addEventListener('click', () => {
  vocalMuted = !vocalMuted; muteVocalBtn.textContent = vocalMuted ? 'VOZ MUTED' : 'VOZ ON'; muteVocalBtn.classList.toggle('active', !vocalMuted);
  if (vocalGainA) vocalGainA.gain.setTargetAtTime(vocalMuted ? 0 : parseFloat(vocalVol.value), audioCtx.currentTime, 0.05);
});
document.getElementById('lowEq').addEventListener('input', (e) => { if (lowFilter) lowFilter.gain.value = e.target.value; });
document.getElementById('midEq').addEventListener('input', (e) => { if (midFilter) midFilter.gain.value = e.target.value; });
document.getElementById('highEq').addEventListener('input', (e) => { if (highFilter) highFilter.gain.value = e.target.value; });


// =====================================================================
// BARRAS DE POSICIÓN: forma de onda + cabezal. Clic o arrastre = seek
// =====================================================================
const BINS_ONDA = 2000;
const ondas = {
  A: { canvas: document.getElementById('seekA'), lane: document.getElementById('laneA'), tiempo: document.getElementById('timeA'),
       color: '#38bdf8', picosInst: null, picosVoz: null, cache: null, scrub: null, textoTiempo: '' },
  B: { canvas: document.getElementById('seekB'), lane: document.getElementById('laneB'), tiempo: document.getElementById('timeB'),
       color: '#f43f5e', picosInst: null, picosVoz: null, cache: null, scrub: null, textoTiempo: '' }
};

const bufferDeDeck = (d) => d === 'A' ? bufInstA : bufB;
const duracionDeck = (d) => { const b = bufferDeDeck(d); return b ? b.duration : 0; };
function posicionDeck(d) {
  const dur = duracionDeck(d); if (!dur) return 0;
  const reproduciendo = d === 'A' ? playingA : playingB;
  const t = reproduciendo ? audioCtx.currentTime - (d === 'A' ? startA : startB) : (d === 'A' ? offsetA : offsetB);
  return Math.max(0, Math.min(dur, t));
}
function formatoTiempo(s) {
  s = Math.max(0, Math.floor(s)); const m = Math.floor(s / 60);
  return String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

function calcularPicos(buf, bins) {
  const picos = new Float32Array(bins), n = buf.length, paso = n / bins;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const data = buf.getChannelData(c);
    for (let b = 0; b < bins; b++) {
      const ini = Math.floor(b * paso), fin = Math.min(n, Math.floor((b + 1) * paso));
      const salto = Math.max(1, Math.floor((fin - ini) / 200)); // muestreo rápido
      let m = 0;
      for (let i = ini; i < fin; i += salto) { const v = Math.abs(data[i]); if (v > m) m = v; }
      if (m > picos[b]) picos[b] = m;
    }
  }
  return picos;
}

function ajustarCanvasOnda(d) {
  const o = ondas[d], cv = o.canvas; if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.floor(cv.clientWidth * dpr)), h = Math.max(1, Math.floor(cv.clientHeight * dpr));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; construirCacheOnda(d); }
}

function construirCacheOnda(d) {
  const o = ondas[d]; o.cache = null;
  if (!o.picosInst) return;
  const w = o.canvas.width, h = o.canvas.height;
  const oc = document.createElement('canvas'); oc.width = w; oc.height = h;
  const g = oc.getContext('2d'), mid = h / 2;
  let max = 0;
  for (let i = 0; i < BINS_ONDA; i++) { if (o.picosInst[i] > max) max = o.picosInst[i]; if (o.picosVoz && o.picosVoz[i] > max) max = o.picosVoz[i]; }
  max = max || 1;
  const pintar = (picos, color, alpha, escala) => {
    g.globalAlpha = alpha; g.fillStyle = color;
    for (let x = 0; x < w; x++) {
      const p = picos[Math.min(BINS_ONDA - 1, Math.floor((x / w) * BINS_ONDA))] / max;
      const alto = Math.max(1, p * (h - 2) * escala);
      g.fillRect(x, mid - alto / 2, 1, alto);
    }
  };
  pintar(o.picosInst, o.color, 0.65, 1);
  if (o.picosVoz) pintar(o.picosVoz, '#34d399', 0.9, 0.7); // voz separada, encima
  g.globalAlpha = 1;
  o.cache = oc;
}

function cargarOnda(d) {
  const o = ondas[d], buf = bufferDeDeck(d); if (!buf || !o.canvas) return;
  o.picosInst = calcularPicos(buf, BINS_ONDA);
  o.picosVoz = (d === 'A' && stemModeA && bufVocalA) ? calcularPicos(bufVocalA, BINS_ONDA) : null;
  o.lane.classList.remove('vacio');
  ajustarCanvasOnda(d); construirCacheOnda(d);
}

function limpiarOnda(d) {
  const o = ondas[d]; if (!o.canvas) return;
  o.picosInst = o.picosVoz = o.cache = null; o.scrub = null; o.lane.classList.add('vacio');
}

function irAPosicion(d, t) {
  const dur = duracionDeck(d); if (!dur) return;
  t = Math.max(0, Math.min(dur - 0.05, t));
  if (d === 'A') { const sonando = playingA; if (sonando) stopDeckA(); offsetA = t; if (sonando) startDeckA(); }
  else           { const sonando = playingB; if (sonando) stopDeckB(); offsetB = t; if (sonando) startDeckB(); }
}

function dibujarBarras() {
  requestAnimationFrame(dibujarBarras);
  for (const d of ['A', 'B']) {
    const o = ondas[d], cv = o.canvas; if (!cv) continue;
    const g = cv.getContext('2d'), w = cv.width, h = cv.height;
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#0a0d14'; g.fillRect(0, 0, w, h);
    const dur = duracionDeck(d);
    if (!dur || !o.cache) {
      g.fillStyle = '#1e293b'; g.fillRect(0, Math.floor(h / 2), w, 1);
      if (o.textoTiempo !== '00:00 / 00:00') { o.tiempo.textContent = '00:00 / 00:00'; o.textoTiempo = '00:00 / 00:00'; }
      continue;
    }
    g.drawImage(o.cache, 0, 0);
    const pos = o.scrub !== null ? o.scrub * dur : posicionDeck(d);
    const x = Math.round((pos / dur) * w);
    g.fillStyle = 'rgba(255,255,255,0.14)'; g.fillRect(0, 0, x, h);           // parte ya reproducida
    g.fillStyle = '#ffffff'; g.fillRect(Math.max(0, x - 1), 0, 2, h);           // cabezal
    const txt = formatoTiempo(pos) + ' / ' + formatoTiempo(dur);
    if (txt !== o.textoTiempo) { o.tiempo.textContent = txt; o.textoTiempo = txt; }
  }
}

function proporcionDesdeEvento(cv, e) {
  const r = cv.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1)));
}
for (const d of ['A', 'B']) {
  const o = ondas[d], cv = o.canvas; if (!cv) continue;
  cv.addEventListener('pointerdown', (e) => {
    if (!duracionDeck(d)) return;
    if (cv.setPointerCapture) { try { cv.setPointerCapture(e.pointerId); } catch (_) {} }
    o.scrub = proporcionDesdeEvento(cv, e);
  });
  cv.addEventListener('pointermove', (e) => { if (o.scrub !== null) o.scrub = proporcionDesdeEvento(cv, e); });
  const soltar = (e) => {
    if (o.scrub === null) return;
    const p = e.type === 'pointercancel' ? o.scrub : proporcionDesdeEvento(cv, e);
    o.scrub = null; irAPosicion(d, p * duracionDeck(d));
  };
  cv.addEventListener('pointerup', soltar);
  cv.addEventListener('pointercancel', soltar);
}
window.addEventListener('resize', () => { ajustarCanvasOnda('A'); ajustarCanvasOnda('B'); });
ajustarCanvasOnda('A'); ajustarCanvasOnda('B');
dibujarBarras();
