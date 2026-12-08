// ==========================================
// fotokita.space — Web Photobox (Vanilla JS + MediaPipe)
// ==========================================

// ----- State Machine (sama persis seperti asli) -----
const PHASE = { IDLE: "IDLE", LIVE: "LIVE", AIMING: "AIMING", CAPTURE: "CAPTURE", COOLDOWN: "COOLDOWN", REVIEW: "REVIEW", DONE: "DONE" };

let phase = PHASE.IDLE;
let photos = [];        // array {blob, filter}
let livePhotos = [];    // sementara dari session live
let shotCount = 0;
let isLiveMode = true;
let currentFilter = "normal";

// ----- MediaPipe Hands -----
let hands;
let video;
let canvasCtx;
let lastPeaceTime = 0;
const PEACE_DEBOUNCE = 200; // ms

// ----- Photo parameters (dari chunk asli) -----
const TOTAL_SHOTS = 4;
const COOLDOWN_MS = 1500;
const CAPTURE_WIDTH = 1080;
const CAPTURE_HEIGHT = 1920;
const MAX_BLUR = 10; // threshold Laplacian variance
const BLUR_WINDOW = 5; // count consecutive sharp frames

// ----- DOM elements -----
const cover = document.getElementById("cover");
const cameraView = document.getElementById("cameraView");
const videoElement = document.getElementById("video");
const canvasElement = document.getElementById("canvas");
const peaceHint = document.getElementById("peaceHint");
const controls = document.getElementById("controls");
const toggleBtn = document.getElementById("toggleBtn");
const retakeBtn = document.getElementById("retakeBtn");
const flashBtn = document.getElementById("flashBtn");
const flashIcon = document.getElementById("flashIcon");
const shotsIndicator = document.getElementById("shotsIndicator");
const reviewScreen = document.getElementById("reviewScreen");
const strippedCanvasEl = document.getElementById("strippedCanvas");
const filterOptionsEl = document.getElementById("filterOptions");
const saveBtn = document.getElementById("saveBtn");
const doneBtn = document.getElementById("doneBtn");
const liveText = document.getElementById("liveText");

// ----- Filter definitions (dari chunk asli) -----
const FILTERS = {
  normal: { name: "Normal", apply: (ctx, cw, ch) => ctx.drawImage(video, 0, 0, cw, ch) },
  coquette: { name: "Coquette", apply: (ctx, cw, ch) => {
    // simple pink/monochrome overlay
    ctx.fillStyle = "#ffc8dd";
    ctx.globalCompositeOperation = "multiply";
    ctx.drawImage(video, 0, 0, cw, ch);
    ctx.globalCompositeOperation = "source-over";
  }},
  vivid: { name: "Vivid", apply: (ctx, cw, ch) => {
    ctx.drawImage(video, 0, 0, cw, ch);
    ctx.filter = "saturate(1.5) contrast(1.2)";
    ctx.fillRect(0, 0, cw, ch);
    ctx.filter = "none";
  }},
  mono: { name: "Mono", apply: (ctx, cw, ch) => {
    ctx.drawImage(video, 0, 0, cw, ch);
    ctx.filter = "grayscale(100%)";
    ctx.fillRect(0, 0, cw, ch);
    ctx.filter = "none";
  }},
  fade: { name: "Fade", apply: (ctx, cw, ch) => {
    ctx.drawImage(video, 0, 0, cw, ch);
    ctx.fillStyle = "rgba(255,255,255,0.3)";
    ctx.fillRect(0, 0, cw, ch);
  }},
  warm: { name: "Warm", apply: (ctx, cw, ch) => {
    ctx.drawImage(video, 0, 0, cw, ch);
    ctx.filter = "sepia(0.5) warmth(1.2)";
    ctx.fillRect(0, 0, cw, ch);
    ctx.filter = "none";
  }}
};

// ----- INIT MediaPipe Hands -----
async function initMediaPipe() {
  // Load MediaPipe from CDN
  if (window.MP) {
    hands = new window.MP.Hands({
      maxNumHands: 1,
      modelComplexity: 1,
      minDetectionConfidence: 0.7,
      minTrackingConfidence: 0.7
    });
    console.log("MediaPipe Hands loaded");
  } else {
    // fallback: load script
    await loadMediaPipeScript();
  }
}

function loadMediaPipeScript() {
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/@mediapipe/hands";
    script.async = false;
    script.onload = resolve;
    document.head.appendChild(script);
  });
}

// ----- VIDEO START / STOP -----
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", aspectRatio: 9/16 },
      audio: false
    });
    videoElement.srcObject = stream;
    return new Promise((resolve) => {
      videoElement.onloadeddata = () => resolve(true);
    });
  } catch (e) {
    console.error("Camera error:", e);
    alert("Tidak bisa mengakses kamera. Izinkan izin kamera.");
    return false;
  }
}

// ----- PEACE DETECTION (index + middle finger up) -----
function isPeaceSign(landmarks) {
  if (!landmarks || landmarks.length < 21) return false;
  const {x: ix, y: iy} = landmarks[8];   // index tip
  const {x: mx, y: my} = landmarks[12];  // middle tip
  const {x: ip, y: ip2} = landmarks[5];  // index pip
  const {x: mp, y: mp2} = landmarks[9];  // middle pip

  // Finger tip above pip = finger up
  const indexUp = iy < ip2;
  const middleUp = my < mp2;

  // Peace: both index and middle up, others down (simplified)
  // Ring and pinky tips below their pips = folded
  const ringTip = landmarks[16];
  const pinkyTip = landmarks[20];
  const ringFolded = ringTip.y > landmarks[14].y;
  const pinkyFolded = pinkyTip.y > landmarks[18].y;

  return indexUp && middleUp && ringFolded && pinkyFolded;
}

// ----- BLUR DETECTION (Laplacian variance) -----
function computeBlurScore(imgData) {
  const pixels = imgData.data;
  let sum = 0, count = 0;
  for (let y = 1; y < imgData.height - 1; y++) {
    for (let x = 1; x < imgData.width - 1; x++) {
      const i = (y * imgData.width + x) * 4;
      const r = pixels[i], g = pixels[i+1], b = pixels[i+2];
      // Laplacian approximation
      const lapl = Math.abs(r - pixels[(y-1)*imgData.width+(x-1)*4+0]) +
                   Math.abs(g - pixels[(y-1)*imgData.width+(x-1)*4+1]) +
                   Math.abs(b - pixels[(y-1)*imgData.width+(x-1)*4+2]);
      sum += lapl;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

// ----- RENDER HELPERS -----
function renderShotsIndicator() {
  shotsIndicator.innerHTML = "";
  for (let i = 0; i < TOTAL_SHOTS; i++) {
    const dot = document.createElement("div");
    dot.className = `w-3 h-3 rounded-full ${i < shotCount ? "bg-green-500" : "bg-gray-400/50"} transition-colors`;
    shotsIndicator.appendChild(dot);
  }
}

function setPhase(newPhase) {
  phase = newPhase;
  // Update UI
  switch (newPhase) {
    case PHASE.IDLE:
      cover.classList.remove("hidden");
      cameraView.classList.add("hidden");
      controls.classList.add("hidden");
      break;
    case PHASE.LIVE:
      cover.classList.add("hidden");
      cameraView.classList.remove("hidden");
      controls.classList.remove("hidden");
      liveText.textContent = "Mulai Sesi";
      break;
    case PHASE.AIMING:
      peaceHint.textContent = "Peace terdeteksi! Jepret dalam 1.5s...";
      peaceHint.classList.remove("hidden");
      break;
    case PHASE.CAPTURE:
      // capture frame
      const cw = CAPTURE_WIDTH;
      const ch = CAPTURE_HEIGHT;
      canvasElement.width = cw;
      canvasElement.height = ch;
      const ctx = canvasElement.getContext("2d");
      // draw video with filter
      FILTERS[currentFilter]?.apply(ctx, cw, ch);
      // capture blob
      canvasElement.toBlob((blob) => {
        if (blob) {
          photos.push({ blob, filter: currentFilter });
          shotCount++;
          renderShotsIndicator();
        }
        phase = PHASE.COOLDOWN;
        setTimeout(() => { phase = PHASE.REVIEW; showReview(); }, COOLDOWN_MS);
      }, "image/jpeg", 0.92);
      break;
    case PHASE.COOLDOWN:
      peaceHint.classList.add("hidden");
      break;
    case PHASE.REVIEW:
      showReview();
      break;
    case PHASE.DONE:
      // done - bisa di-reset
      break;
  }
  console.log("Phase:", newPhase);
}

// ----- SHOW REVIEW SCREEN -----
function showReview() {
  reviewScreen.classList.remove("hidden");
  // build strip vertically
  const stripCanvas = document.createElement("canvas");
  const stripCtx = stripCanvas.getContext("2d");
  const stripWidth = 1080;
  const stripHeight = CAPTURE_HEIGHT * photos.length;
  stripCanvas.width = stripWidth;
  stripCanvas.height = stripHeight;

  function loadImgFromBlob(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(new ImageBitmap(e.target.result));
    reader.readAsDataURL(blob);
  });
}
photos.forEach((p, i) => {
  stripCtx.save();
  stripCtx.filter = `${p.filter === "normal" ? "none" : FILTERS[p.filter]?.name || "none"}`;
  const img = p.blob ? loadImgFromBlob(p.blob) : Promise.resolve(video);
  img.then((resolvedImg) => {
    stripCtx.drawImage(resolvedImg, 0, 0, stripWidth, CAPTURE_HEIGHT);
    stripCtx.restore();
  });
});

  strippedCanvasEl.src = stripCanvas.toDataURL("image/jpeg", 1);
  filterOptionsEl.innerHTML = "";
  Object.keys(FILTERS).forEach(key => {
    const btn = document.createElement("button");
    btn.className = `px-4 py-2 rounded-xl border border-${key === "normal" ? "white" : "transparent"} text-sm hover:bg-gray-700 transition-colors ${key === "normal" ? "bg-white text-black" : ""}`;
    btn.textContent = FILTERS[key].name;
    btn.onclick = () => {
      currentFilter = key;
      Object.keys(FILTERS).forEach(k => filterOptionsEl.querySelector(`button`)?.classList.remove("bg-white", "text-black"));
      btn.classList.add("bg-white", "text-black");
      setPhase(PHASE.IDLE); // close review, go back to IDLE with new filter
    };
    filterOptionsEl.appendChild(btn);
  });
}

// ----- CREATE IMAGE BITMAP FROM BLOB -----
function createImageBitmapFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(new ImageBitmap(e.target.result));
    reader.readAsDataURL(blob);
  });
}

// ----- SAVE PHOTO -----
function savePhoto() {
  // strip canvas ke download
  const link = document.createElement("a");
  link.download = `fotokita-${Date.now()}.jpg`;
  link.href = strippedCanvasEl.src;
  link.click();
  setPhase(PHASE.DONE);
}

// ----- MAIN -----
async function init() {
  // Init MediaPipe
  await initMediaPipe();

  // Start camera
  const cameraReady = await startCamera();
  if (!cameraReady) return;

  video = videoElement;
  canvasCtx = canvasElement.getContext("2d");

  // UI events
  toggleBtn.onclick = () => {
    if (phase === PHASE.IDLE || phase === PHASE.DONE) {
      setPhase(PHASE.LIVE);
    } else if (phase === PHASE.LIVE) {
      setPhase(PHASE.IDLE);
    }
  };

  retakeBtn.onclick = () => {
    photos = [];
    shotCount = 0;
    renderShotsIndicator();
    reviewScreen.classList.add("hidden");
    setPhase(PHASE.IDLE);
  };

  flashBtn.onclick = () => {
    // toggle flash logic (simpan state)
    const isOn = flashIcon.style.filter !== "brightness(1.4)";
    flashIcon.style.filter = isOn ? "brightness(1.4)" : "brightness(1)";
  };

  // Keyboard shortcut: Press space to capture when in AIMING
  document.onkeydown = (e) => {
    if (e.code === "Space" && phase === PHASE.AIMING) {
      e.preventDefault();
      // auto capture after peace detected
      setPhase(PHASE.CAPTURE);
    }
  };

  // Set initial phase
  setPhase(PHASE.IDLE);
}

// ----- RUN -----
init().then(() => {
  // auto-start after small delay for UI to settle
});

// Export for debugging (optional)
window.fotokita = { setPhase, PHASE, FILTERS };