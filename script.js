const MODEL_URL = "./model/"; // carpeta con model.json + metadata.json
let model;

// Utils
const $ = (id) => document.getElementById(id);
const fmtPct = (p) => (p*100).toFixed(1) + "%";
const log2 = (x) => Math.log(x) / Math.log(2);

// Cámara
let stream = null;
let camLoopRunning = false;
let lastInferTs = 0;
let frameCount = 0;
let lastFpsTs = 0;

/* ===================== Overlay de carga ===================== */
// Se inyecta automáticamente si no existe en el HTML
function ensureLoadingOverlay(){
  if (document.getElementById("loadingOverlay")) return;
  const overlay = document.createElement("div");
  overlay.id = "loadingOverlay";
  overlay.style.cssText = `
    position:fixed; inset:0; background:rgba(5,8,20,.55);
    backdrop-filter:blur(6px); display:none; align-items:center; justify-content:center;
    z-index:9999;
  `;
  const card = document.createElement("div");
  card.style.cssText = `
    background:linear-gradient(180deg, rgba(255,255,255,.08), rgba(255,255,255,.03));
    border:1px solid rgba(255,255,255,.15);
    border-radius:16px; padding:22px 28px; text-align:center;
    box-shadow:0 14px 36px rgba(0,0,0,.35); color:#e6ebff; font-weight:600; letter-spacing:.2px;
  `;
  const spinner = document.createElement("div");
  spinner.style.cssText = `
    width:34px; height:34px; border-radius:50%;
    border:3px solid rgba(255,255,255,.25); border-top-color:#7aa2ff;
    animation:spin .9s linear infinite; margin:0 auto 10px;
  `;
  // inyectar keyframes si no existen
  const style = document.createElement("style");
  style.textContent = `@keyframes spin{to{transform:rotate(360deg)}}`;
  document.head.appendChild(style);

  const p = document.createElement("p");
  p.textContent = "Analizando…";

  card.appendChild(spinner);
  card.appendChild(p);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}
function showLoading(){ ensureLoadingOverlay(); $("loadingOverlay").style.display = "flex"; }
function hideLoading(){ const o = $("loadingOverlay"); if (o) o.style.display = "none"; }

/* =========== Animación para las barras de probabilidad =========== */
function animateBarFill(elSpan, pctText){
  // arranca en 0% y luego anima a pctText
  elSpan.style.width = "0%";
  elSpan.style.transition = "width .8s cubic-bezier(.22,.8,.24,1)";
  requestAnimationFrame(()=>{ elSpan.style.width = pctText; });
}

/* ====================== Cargar modelo ====================== */
(async () => {
  try {
    const modelURL = MODEL_URL + "model.json";
    const metadataURL = MODEL_URL + "metadata.json";
    model = await tmImage.load(modelURL, metadataURL);

    const classes = model.getClassLabels ? model.getClassLabels() : [];
    $("status").textContent = "Modelo cargado ✅" + (classes.length ? " • Clases: " + classes.join(" / ") : "");
  } catch (e) {
    $("status").textContent = "Error cargando modelo: " + e.message;
  }
})();

/* ================= Subir imagen (foto) ================= */
$("fileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  stopCamera(); // por si estaba la cámara encendida

  const url = URL.createObjectURL(file);
  const img = $("preview");
  const empty = $("emptyState");
  const video = $("video");

  video.style.display = "none";
  img.src = url;
  img.onload = async () => {
    empty.style.display = "none";
    img.style.display = "block";

    // Overlay de carga con duración amigable (mín 800ms, máx 3000ms)
    const t0 = performance.now();
    showLoading();
    await runInference(img);
    const elapsed = performance.now() - t0;
    const MIN = 800, MAX = 3000;
    const extra = Math.min(Math.max(MIN - elapsed, 0), Math.max(MAX - elapsed, 0));
    setTimeout(hideLoading, extra);
  };
});

/* =================== Botones de cámara =================== */
$("camStart").addEventListener("click", startCamera);
$("camStop").addEventListener("click", stopCamera);

async function startCamera(){
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    const video = $("video");
    const img = $("preview");
    const empty = $("emptyState");

    img.style.display = "none";
    empty.style.display = "none";
    video.style.display = "block";
    video.srcObject = stream;

    $("camStart").style.display = "none";
    $("camStop").style.display = "inline-block";

    camLoopRunning = true;
    frameCount = 0;
    lastFpsTs = performance.now();
    camLoop();
  } catch (e) {
    $("status").textContent = "No se pudo abrir la cámara: " + e.message;
  }
}

function stopCamera(){
  camLoopRunning = false;
  if (stream){
    stream.getTracks().forEach(t => t.stop());
    stream = null;
  }
  $("video").style.display = "none";
  $("emptyState").style.display = "flex"; // vuelve al estado vacío
  $("camStart").style.display = "inline-block";
  $("camStop").style.display = "none";
  $("m-fps").textContent = "—";
}

/* ====== Bucle de cámara (clasifica ~cada 300 ms) ====== */
async function camLoop(){
  if (!camLoopRunning) return;
  const now = performance.now();

  // throttle: inferir cada ~300ms
  if (now - lastInferTs > 300){
    lastInferTs = now;
    const video = $("video");
    const canvas = $("canvas");
    // asegurar tamaño canvas = tamaño video efectivo
    if (video.videoWidth && video.videoHeight){
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      await runInference(canvas);
      frameCount++;
    }
  }

  // Calcular FPS aproximado cada segundo
  if (now - lastFpsTs > 1000){
    $("m-fps").textContent = frameCount.toString();
    frameCount = 0;
    lastFpsTs = now;
  }

  requestAnimationFrame(camLoop);
}

/* === Inferencia con TTA + decisión (incluye 'No es un auto ni una moto') + barras animadas === */
async function runInference(sourceEl){
  if (!model) return;

  const t0 = performance.now();
  const preds = await predictWithTTA(sourceEl);
  const t1 = performance.now();
  const latency = (t1 - t0).toFixed(1) + " ms";

  // métricas
  const top1 = preds[0];
  const top2 = preds[1] || {className:"—", probability:0};
  const probs = preds.map(p => p.probability);
  const entropy = -probs.reduce((acc,p)=> acc + (p>0 ? p*log2(p) : 0), 0);
  const marginVal = top1.probability - top2.probability;

  // UMBRALES (ajústalos tras probar con tu dataset)
  const TH_CONFIDENCE = 0.90; // confianza mínima para aceptar clase
  const TH_MARGIN = 0.30;     // diferencia mínima top1-top2
  const TH_ENTROPY = 0.75;    // distribución "plana" => duda

  // Decisión final:
  // Si no hay suficiente confianza, margen o la entropía es alta,
  // devolvemos "No es un auto ni una moto" en lugar de forzar auto/moto.
  let decision;
  if (top1.probability < TH_CONFIDENCE || marginVal < TH_MARGIN || entropy > TH_ENTROPY) {
    decision = "No es un auto ni una moto";
  } else {
    decision = top1.className; // "auto" o "moto"
  }

  // Render métricas
  $("m-top1").textContent = decision;
  $("m-top1p").textContent = decision.includes("No es") ? "—" : fmtPct(top1.probability);
  $("m-top2").textContent = `${top2.className} (${fmtPct(top2.probability)})`;
  $("m-margin").textContent = (marginVal*100).toFixed(1) + " pp";
  $("m-entropy").textContent = entropy.toFixed(3) + " bits";
  $("m-latency").textContent = latency;

  // tamaño de imagen/video procesado
  const w = sourceEl.width || sourceEl.naturalWidth || 0;
  const h = sourceEl.height || sourceEl.naturalHeight || 0;
  $("m-size").textContent = w && h ? `${w}×${h}px` : "—";

  // Barras por clase (con animación de llenado)
  const probsList = $("probs");
  probsList.innerHTML = "";
  preds.forEach(p => {
    const row = document.createElement("div");
    row.className = "prob-item";

    const label = document.createElement("div");
    label.className = "prob-label";
    label.textContent = p.className;

    const bar = document.createElement("div");
    bar.className = "bar";
    const fill = document.createElement("span");
    bar.appendChild(fill);

    const pct = document.createElement("div");
    pct.className = "prob-pct";
    const pctText = (p.probability*100).toFixed(1) + "%";
    pct.textContent = pctText;

    row.appendChild(label);
    row.appendChild(bar);
    row.appendChild(pct);
    probsList.appendChild(row);

    // anima el llenado 0% -> X%
    animateBarFill(fill, pctText);
  });
}

/* ===== TTA: original + espejo -> promedio por clase ===== */
async function predictWithTTA(el){
  const p1 = await model.predict(el, false);

  // espejar a canvas temporal si es imagen o video/canvas
  const w = el.width || el.naturalWidth;
  const h = el.height || el.naturalHeight;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  ctx.translate(w, 0); ctx.scale(-1,1);
  ctx.drawImage(el, 0, 0, w, h);
  const p2 = await model.predict(c, false);

  const map = new Map();
  [...p1, ...p2].forEach(p => {
    map.set(p.className, (map.get(p.className)||0) + p.probability/2);
  });
  const merged = [...map.entries()].map(([className, probability])=>({className, probability}));
  merged.sort((a,b)=> b.probability - a.probability);
  return merged;
}
