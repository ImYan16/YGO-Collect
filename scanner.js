const SCANNER_OCR_SCRIPT = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
const SCANNER_WORKER_SCRIPT = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js";
const SCANNER_CORE_PATH = "https://cdn.jsdelivr.net/npm/tesseract.js-core@5";
const SCANNER_LANGUAGE_PATH = "https://tessdata.projectnaptha.com/4.0.0";
const SCANNER_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const SCANNER_CAMERA_TIMEOUT = 15000;
const SCANNER_PREPROCESS_TIMEOUT = 60000;
const SCANNER_OCR_LOAD_TIMEOUT = 30000;
const SCANNER_OCR_TIMEOUT = 45000;
const SCANNER_NAME_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'&- ";
const SCANNER_CODE_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/";
const SCANNER_TEXT_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'\"&-()/.,:;!?%+*_=<>[] ";

let scannerWorkerPromise = null;
let scannerWorkerInstance = null;
let scannerImageWorkerInstance = null;
let scannerImageWorkerRequestId = 0;
const scannerImageWorkerRequests = new Map();
let scannerCameraStream = null;
let scannerCameraFacingMode = "environment";
let scannerImageBlob = null;
let scannerImageObjectUrl = "";
let scannerImageDimensions = null;
let scannerImageDecodeMs = null;
let scannerPipelineUrls = [];
let scannerRecognitionToken = 0;
let scannerRecognitionStartedAt = 0;
let scannerUploadToken = 0;
let scannerPipelineState = null;
let scannerDebugState = null;
let scannerIndex = null;
let scannerIndexPromise = null;
let scannerCandidateList = [];
let scannerOcrMatches = [];
let scannerSelectedMatch = null;
let scannerQueue = [];
let scannerOcrConfidence = null;
let scannerPerformance = null;
let scannerPrepared = false;
let scannerEventsBound = false;
let scannerRecognitionActive = false;
const scannerArtworkHashCache = new Map();

function scannerNormalizeText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function scannerNormalizeCode(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function scannerDescriptionTokens(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .match(/[a-z0-9]{2,}/g) || [];
}

function scannerNameSimilarity(left, right) {
  const a = scannerNormalizeText(left);
  const b = scannerNormalizeText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    const coverage = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return coverage >= 0.5 ? coverage : 0;
  }
  if (Math.min(a.length, b.length) < 3) return 0;
  if (Math.min(a.length, b.length) / Math.max(a.length, b.length) < 0.5) return 0;

  const bigrams = value => {
    const pairs = new Map();
    for (let index = 0; index < value.length - 1; index += 1) {
      const pair = value.slice(index, index + 2);
      pairs.set(pair, (pairs.get(pair) || 0) + 1);
    }
    return pairs;
  };
  const leftPairs = bigrams(a);
  const rightPairs = bigrams(b);
  let overlap = 0;
  leftPairs.forEach((count, pair) => {
    overlap += Math.min(count, rightPairs.get(pair) || 0);
  });
  return (2 * overlap) / (a.length + b.length - 2);
}

function scannerArtworkHash(source, width, height, region) {
  const cropX = width * region.x;
  const cropY = height * region.y;
  const cropWidth = width * region.width;
  const cropHeight = height * region.height;
  const canvas = document.createElement("canvas");
  canvas.width = 8;
  canvas.height = 8;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, cropX, cropY, cropWidth, cropHeight, 0, 0, 8, 8);
  const pixels = context.getImageData(0, 0, 8, 8).data;
  const luminance = [];
  for (let index = 0; index < pixels.length; index += 4) {
    luminance.push(
      Math.round(pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114)
    );
  }
  const average = luminance.reduce((sum, value) => sum + value, 0) / luminance.length;
  return luminance.map(value => value >= average ? "1" : "0").join("");
}

async function getScannerArtworkHash(url) {
  if (!url) return null;
  if (scannerArtworkHashCache.has(url)) return scannerArtworkHashCache.get(url);
  const hashPromise = loadShareImage(url).then(image => {
    if (!image) return null;
    try {
      return scannerArtworkHash(image, image.naturalWidth, image.naturalHeight, {
        x: 0.07,
        y: 0.28,
        width: 0.86,
        height: 0.43
      });
    } catch (error) {
      return null;
    }
  });
  scannerArtworkHashCache.set(url, hashPromise);
  const hash = await hashPromise;
  if (!hash) scannerArtworkHashCache.delete(url);
  return hash;
}

async function rankScannerArtworkMatches(canvas, matches) {
  if (!matches.length) return [];
  let scannedHash;
  try {
    scannedHash = scannerArtworkHash(canvas, canvas.width, canvas.height, {
      x: 0.07,
      y: 0.27,
      width: 0.86,
      height: 0.43
    });
  } catch (error) {
    return [];
  }
  if (!scannedHash) return [];
  const visualMatches = await Promise.all(matches.slice(0, 6).map(async match => {
    const imageUrl = getCardImageUrl(match.card, false);
    const referenceHash = await getScannerArtworkHash(imageUrl);
    if (!referenceHash) return null;
    let differences = 0;
    for (let index = 0; index < scannedHash.length; index += 1) {
      if (scannedHash[index] !== referenceHash[index]) differences += 1;
    }
    const artworkScore = 1 - differences / scannedHash.length;
    return {
      ...match,
      artworkScore,
      score: Math.max(match.score * 0.35, artworkScore * 0.8 + match.score * 0.2),
      source: "artwork"
    };
  }));
  return visualMatches
    .filter(match => match && match.artworkScore >= 0.45)
    .sort((left, right) => right.score - left.score)
    .slice(0, 8);
}

function buildScannerIndex() {
  if (scannerIndexPromise) return scannerIndexPromise;
  scannerIndexPromise = loadLocalCardDatabase().then(cards => {
    const byCode = new Map();
    const byName = new Map();
    const byId = new Map();
    const byArchetype = new Map();
    const descriptionTokens = [];
    const descriptionFrequency = new Map();

    cards.forEach(card => {
      const nameKey = scannerNormalizeText(card.name);
      if (nameKey) byName.set(nameKey, card);
      const miscInfo = Array.isArray(card.misc_info) ? card.misc_info : [card.misc_info];
      const ids = [
        card.id,
        card.card_id,
        card.cardId,
        card.passcode,
        card.konami_id,
        card.konamiId,
        ...miscInfo.flatMap(info => [info?.konami_id, info?.konamiId])
      ];
      ids.forEach(id => {
        if (id == null) return;
        const key = String(id).trim().toLowerCase();
        if (!key) return;
        if (!byId.has(key)) byId.set(key, []);
        if (!byId.get(key).some(entry => String(entry.id) === String(card.id))) {
          byId.get(key).push(card);
        }
      });
      const archetypeKey = scannerNormalizeText(card.archetype);
      if (archetypeKey) {
        if (!byArchetype.has(archetypeKey)) byArchetype.set(archetypeKey, []);
        byArchetype.get(archetypeKey).push(card);
      }
      const cardDescriptionTokens = new Set(scannerDescriptionTokens(card.desc));
      descriptionTokens.push({ card, tokens: cardDescriptionTokens });
      cardDescriptionTokens.forEach(token => {
        descriptionFrequency.set(token, (descriptionFrequency.get(token) || 0) + 1);
      });
      getCardPrintings(card).forEach(printing => {
        const code = scannerNormalizeCode(printing.code);
        if (!code) return;
        if (!byCode.has(code)) byCode.set(code, []);
        byCode.get(code).push({ card, printing });
      });
    });

    const byDescriptionToken = new Map();
    const maxDescriptionFrequency = Math.max(12, Math.ceil(cards.length * 0.15));
    const frequentDescriptionTokens = new Set();
    descriptionFrequency.forEach((frequency, token) => {
      if (frequency > maxDescriptionFrequency) frequentDescriptionTokens.add(token);
    });
    descriptionTokens.forEach(({ card, tokens }) => {
      tokens.forEach(token => {
        if (frequentDescriptionTokens.has(token)) return;
        if (!byDescriptionToken.has(token)) byDescriptionToken.set(token, []);
        byDescriptionToken.get(token).push(card);
      });
    });

    scannerIndex = {
      cards,
      byCode,
      byName,
      byId,
      byArchetype,
      byDescriptionToken,
      frequentDescriptionTokens,
      descriptionDocumentCount: cards.length
    };
    return scannerIndex;
  }).catch(error => {
    scannerIndexPromise = null;
    throw error;
  });
  return scannerIndexPromise;
}

function setScannerStatus(message, isError = false) {
  const status = document.getElementById("scannerStatus");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("is-error", isError);
}

function updateScannerProgress(progress, label) {
  const wrap = document.getElementById("scannerProgress");
  const bar = document.getElementById("scannerProgressBar");
  const text = document.getElementById("scannerProgressText");
  if (!wrap || !bar || !text) return;
  if (progress === null) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  bar.value = Math.max(0, Math.min(1, Number(progress) || 0));
  text.textContent = label;
}

function withScannerTimeout(promise, timeout, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(message);
        error.name = "TimeoutError";
        reject(error);
      }, timeout);
    })
  ]).finally(() => clearTimeout(timer));
}

function scannerImageProcessingError(error) {
  const wrapped = new Error(error?.message || "Image processing could not be completed.");
  wrapped.name = "ScannerImageProcessingError";
  return wrapped;
}

function getScannerImageWorker() {
  if (scannerImageWorkerInstance) return scannerImageWorkerInstance;
  if (typeof Worker !== "function") {
    throw new Error("This browser does not support background image processing.");
  }
  const worker = new Worker(new URL("scanner-image-worker.js?v=2", document.baseURI));
  scannerImageWorkerInstance = worker;
  worker.addEventListener("message", event => {
    const message = event.data || {};
    const request = scannerImageWorkerRequests.get(message.id);
    if (!request) return;
    if (message.type === "progress") {
      request.onProgress?.(message.stage, message.progress);
      return;
    }
    scannerImageWorkerRequests.delete(message.id);
    if (message.type === "result") request.resolve(message.result);
    else request.reject(new Error(message.error || "Background image processing failed."));
  });
  worker.addEventListener("error", event => {
    event.preventDefault();
    discardScannerImageWorker(new Error(
      event.message || "The image processing worker stopped unexpectedly."
    ));
  });
  worker.addEventListener("messageerror", () => {
    discardScannerImageWorker(new Error("The image processing worker returned unreadable data."));
  });
  return worker;
}

function discardScannerImageWorker(reason = new Error("Image processing was cancelled.")) {
  const worker = scannerImageWorkerInstance;
  scannerImageWorkerInstance = null;
  worker?.terminate();
  scannerImageWorkerRequests.forEach(request => request.reject(reason));
  scannerImageWorkerRequests.clear();
}

function requestScannerImageProcessing(bitmap, mode, onProgress) {
  const worker = getScannerImageWorker();
  const id = ++scannerImageWorkerRequestId;
  return new Promise((resolve, reject) => {
    scannerImageWorkerRequests.set(id, { resolve, reject, onProgress });
    try {
      worker.postMessage({ type: "process", id, bitmap, mode }, [bitmap]);
    } catch (error) {
      scannerImageWorkerRequests.delete(id);
      reject(error);
    }
  });
}

function revokeScannerPipelineUrls() {
  scannerPipelineUrls.forEach(url => URL.revokeObjectURL(url));
  scannerPipelineUrls = [];
  scannerPipelineState = null;
}

function createScannerPipelineState(result, mode) {
  const createUrl = blob => {
    const url = URL.createObjectURL(blob);
    scannerPipelineUrls.push(url);
    return url;
  };
  return {
    resizedUrl: createUrl(result.resizedBlob),
    cardUrl: createUrl(result.cardBlob),
    processedUrl: createUrl(result.processedBlob),
    nameSourceUrl: createUrl(result.nameSourceBlob),
    nameUrl: createUrl(result.nameBlob),
    codeSourceUrl: createUrl(result.codeSourceBlob),
    codeUrl: createUrl(result.codeBlob),
    textSourceUrl: createUrl(result.textSourceBlob),
    textUrl: createUrl(result.textBlob),
    dimensions: result.dimensions,
    timings: result.timings,
    detected: Boolean(result.detected),
    detectionConfidence: Number(result.detectionConfidence) || 0,
    mode,
    nameMode: mode,
    codeMode: mode,
    textMode: mode
  };
}

async function loadScannerImageBitmap(source) {
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser cannot decode images for background processing.");
  }
  const decoding = createImageBitmap(source);
  try {
    return await withScannerTimeout(
      decoding,
      SCANNER_PREPROCESS_TIMEOUT,
      "Image decoding timed out."
    );
  } catch (error) {
    void decoding.then(bitmap => bitmap.close()).catch(() => {});
    throw error;
  }
}

function getScannerImageDimensions() {
  if (scannerImageDimensions?.width && scannerImageDimensions?.height) {
    return Promise.resolve(scannerImageDimensions);
  }
  const preview = document.getElementById("scannerCapturedImage");
  if (preview.naturalWidth && preview.naturalHeight) {
    scannerImageDimensions = {
      width: preview.naturalWidth,
      height: preview.naturalHeight
    };
    return Promise.resolve(scannerImageDimensions);
  }
  if (preview.complete) {
    return Promise.reject(new Error("The original image could not be decoded."));
  }
  if (typeof preview.decode === "function") {
    const decodeStartedAt = performance.now();
    return withScannerTimeout(
      preview.decode().then(() => {
        scannerImageDimensions = {
          width: preview.naturalWidth,
          height: preview.naturalHeight
        };
        if (scannerImageDecodeMs === null) {
          scannerImageDecodeMs = performance.now() - decodeStartedAt;
        }
        return scannerImageDimensions;
      }),
      SCANNER_PREPROCESS_TIMEOUT,
      "Image decoding timed out."
    );
  }
  return withScannerTimeout(
    new Promise((resolve, reject) => {
      preview.addEventListener("load", () => resolve({
        width: preview.naturalWidth,
        height: preview.naturalHeight
      }), { once: true });
      preview.addEventListener("error", () => reject(new Error("The original image could not be decoded.")), { once: true });
    }),
    SCANNER_PREPROCESS_TIMEOUT,
    "Image decoding timed out."
  );
}

function createScannerOriginalFallback(dimensions) {
  return {
    resizedUrl: scannerImageObjectUrl,
    cardUrl: scannerImageObjectUrl,
    processedUrl: scannerImageObjectUrl,
    nameSourceUrl: scannerImageObjectUrl,
    nameUrl: scannerImageObjectUrl,
    codeSourceUrl: scannerImageObjectUrl,
    codeUrl: scannerImageObjectUrl,
    textSourceUrl: scannerImageObjectUrl,
    textUrl: "",
    dimensions: {
      originalWidth: dimensions.width,
      originalHeight: dimensions.height,
      resizedWidth: dimensions.width,
      resizedHeight: dimensions.height,
      cardWidth: dimensions.width,
      cardHeight: dimensions.height
    },
    timings: { resizeMs: 0, regionExtractionMs: 0, preprocessingMs: 0, workerTotalMs: 0 },
    detected: false,
    detectionConfidence: 0,
    mode: "original",
    nameMode: "original",
    codeMode: "original",
    textMode: "not available",
    fallback: true
  };
}

function getScannerResizedDimensions(width, height) {
  const scale = width > 0 && height > 0
    ? Math.min(1, 1600 / Math.max(width, height))
    : 1;
  return {
    width: Math.max(0, Math.round(width * scale)),
    height: Math.max(0, Math.round(height * scale))
  };
}

async function prepareCardScanner() {
  if (scannerPrepared) {
    refreshScannerDestinations();
    return;
  }
  scannerPrepared = true;
  if (!scannerEventsBound) {
    const upload = document.getElementById("scannerUpload");
    upload?.addEventListener("change", handleScannerUpload);
    document.getElementById("scannerSearch")
      ?.addEventListener("input", searchScannerCards);
    document.getElementById("scannerPrinting")
      ?.addEventListener("change", updateScannerSelectedPrinting);
    document.getElementById("scannerAcquisitionMode")
      ?.addEventListener("change", updateScannerAcquisitionFields);
    document.getElementById("scannerPreprocessMode")
      ?.addEventListener("change", handleScannerPreprocessChange);
    document.getElementById("scannerDebugToggle")
      ?.addEventListener("change", updateScannerDebugView);
    document.getElementById("scannerCancelProcessing")
      ?.addEventListener("click", cancelScannerProcessing);
    document.getElementById("scannerQueue")
      ?.addEventListener("change", handleScannerQueueChange);
    document.getElementById("scannerQueue")
      ?.addEventListener("click", handleScannerQueueClick);
    scannerEventsBound = true;
  }

  updateScannerAcquisitionFields();
  refreshScannerDestinations();
  setScannerStatus("Loading the local card catalog…");
  try {
    await buildScannerIndex();
    setScannerStatus("Camera is off. You can also upload a card image.");
  } catch (error) {
    console.error("Unable to prepare the card scanner:", error);
    scannerPrepared = false;
    setScannerStatus("The local card catalog could not be loaded. Check your connection and try again.", true);
  }
  renderScannerQueue();
}

function refreshScannerDestinations() {
  const select = document.getElementById("scannerDestination");
  if (!select) return;
  const currentValue = select.value;
  select.innerHTML = binders.map(binder =>
    `<option value="${escapeHtml(binder.id)}">${escapeHtml(binder.name)}</option>`
  ).join("");
  select.value = binders.some(binder => binder.id === currentValue)
    ? currentValue
    : binders.some(binder => binder.id === activeBinderId)
      ? activeBinderId
      : binders[0]?.id || DEFAULT_BINDER_ID;
}

function updateScannerAcquisitionFields() {
  const isPurchase = document.getElementById("scannerAcquisitionMode")?.value === "purchase";
  document.getElementById("scannerUnitPriceField").hidden = !isPurchase;
  document.getElementById("scannerSellerField").hidden = !isPurchase;
  document.getElementById("scannerSaveButton").textContent = isPurchase
    ? "Record purchases"
    : "Add all to collection";
}

function handleScannerPreprocessChange() {
  if (!scannerImageBlob || scannerRecognitionActive) return;
  document.getElementById("scannerRetry").disabled = false;
  const mode = document.getElementById("scannerPreprocessMode").value;
  const label = mode === "original"
    ? "Original image selected."
    : `${document.getElementById("scannerPreprocessMode").selectedOptions[0]?.textContent || "Preprocessing"} selected.`;
  setScannerStatus(`${label} Retry OCR to process the uploaded image.`);
}

async function loadScannerOcr() {
  if (window.Tesseract) return window.Tesseract;
  let script = document.querySelector(`script[src="${SCANNER_OCR_SCRIPT}"]`);
  if (script?.dataset.scannerLoadFailed) {
    script.remove();
    script = null;
  }
  try {
    await withScannerTimeout(new Promise((resolve, reject) => {
    if (!script) {
      script = document.createElement("script");
      script.src = SCANNER_OCR_SCRIPT;
      script.async = true;
    }
    script.onload = () => {
      if (window.Tesseract) resolve();
      else reject(new Error("The OCR library did not initialize."));
    };
    script.onerror = () => {
      script.dataset.scannerLoadFailed = "true";
      script.remove();
      reject(new Error("OCR library could not be downloaded."));
    };
    if (!script.isConnected) document.head.appendChild(script);
    }), SCANNER_OCR_LOAD_TIMEOUT, "OCR library did not load within 30 seconds.");
  } catch (error) {
    if (script) {
      script.dataset.scannerLoadFailed = "true";
      script.remove();
    }
    throw error;
  }
  if (!window.Tesseract) throw new Error("The OCR library did not initialize.");
  return window.Tesseract;
}

async function getScannerWorker() {
  if (!scannerWorkerPromise) {
    scannerWorkerPromise = loadScannerOcr().then(async Tesseract => {
      const creation = Promise.resolve().then(() =>
        Tesseract.createWorker("eng", 1, {
        workerPath: SCANNER_WORKER_SCRIPT,
        corePath: SCANNER_CORE_PATH,
        langPath: SCANNER_LANGUAGE_PATH,
        logger: message => {
          if (message.status === "recognizing text") {
            updateScannerProgress(message.progress, "Reading card text…");
          } else if (message.status === "loading language traineddata") {
            updateScannerProgress(message.progress, "Loading English OCR data…");
          } else if (message.status === "loading tesseract core") {
            updateScannerProgress(message.progress, "Loading OCR engine…");
          }
        }
      }));
      let worker;
      try {
        worker = await withScannerTimeout(
          creation,
          SCANNER_OCR_LOAD_TIMEOUT,
          "OCR worker did not initialize within 30 seconds."
        );
      } catch (error) {
        void creation.then(lateWorker => lateWorker.terminate?.()).catch(() => {});
        throw error;
      }
      scannerWorkerInstance = worker;
      return worker;
    }).catch(error => {
      scannerWorkerPromise = null;
      throw error;
    });
  }
  return scannerWorkerPromise;
}

function discardScannerWorker() {
  const worker = scannerWorkerInstance;
  scannerWorkerInstance = null;
  scannerWorkerPromise = null;
  if (worker?.terminate) {
    void worker.terminate().catch(error =>
      console.warn("Unable to stop the timed-out OCR worker:", error)
    );
  }
}

function stopCardScanner() {
  if (scannerCameraStream) {
    scannerCameraStream.getTracks().forEach(track => track.stop());
    scannerCameraStream = null;
  }
  const video = document.getElementById("scannerVideo");
  if (video) {
    video.pause();
    video.srcObject = null;
    video.hidden = true;
  }
  const capture = document.getElementById("scannerCapture");
  if (capture) capture.disabled = true;
  const switchCamera = document.getElementById("scannerSwitchCamera");
  if (switchCamera) switchCamera.hidden = true;
}

function closeCardScannerWorkers() {
  scannerRecognitionToken += 1;
  scannerRecognitionActive = false;
  discardScannerImageWorker(new Error("The scanner page was closed."));
  discardScannerWorker();
  const cancel = document.getElementById("scannerCancelProcessing");
  if (cancel) cancel.hidden = true;
}

async function startScannerCamera() {
  if (window.isSecureContext === false &&
      location.hostname !== "localhost" &&
      location.hostname !== "127.0.0.1") {
    setScannerStatus("Camera access requires HTTPS or localhost. Upload an image instead.", true);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    setScannerStatus("This browser does not support camera access. Upload an image instead.", true);
    return;
  }

  stopCardScanner();
  setScannerStatus("Requesting camera access…");
  let cameraRequest;
  try {
    cameraRequest = navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: scannerCameraFacingMode },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      }
    });
    try {
      scannerCameraStream = await withScannerTimeout(
        cameraRequest,
        SCANNER_CAMERA_TIMEOUT,
        "Camera permission request timed out."
      );
    } catch (error) {
      void cameraRequest.then(stream => {
        stream.getTracks().forEach(track => track.stop());
      }).catch(() => {});
      throw error;
    }
    const video = document.getElementById("scannerVideo");
    video.srcObject = scannerCameraStream;
    video.hidden = false;
    document.getElementById("scannerCapturedImage").hidden = true;
    document.getElementById("scannerPlaceholder").hidden = true;
    document.getElementById("scannerGuide").hidden = false;
    await video.play();
    document.getElementById("scannerCapture").disabled = false;
    document.getElementById("scannerStartCamera").textContent = "Restart camera";
    const devices = typeof navigator.mediaDevices.enumerateDevices === "function"
      ? await navigator.mediaDevices.enumerateDevices().catch(() => [])
      : [];
    document.getElementById("scannerSwitchCamera").hidden =
      devices.filter(device => device.kind === "videoinput").length < 2;
    setScannerStatus("Place one card inside the frame, then capture.");
  } catch (error) {
    stopCardScanner();
    console.error("Unable to start the card scanner camera:", error);
    const message = error?.name === "TimeoutError"
      ? "The camera request timed out. Check browser permissions or upload an image."
      : error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError"
      ? "Camera permission was denied. Allow camera access in browser settings or upload an image."
      : error?.name === "NotFoundError" || error?.name === "DevicesNotFoundError"
        ? "No camera was detected. Upload an image instead."
        : "The camera could not be started. Check browser permissions or upload an image.";
    setScannerStatus(message, true);
  }
}

async function switchScannerCamera() {
  scannerCameraFacingMode = scannerCameraFacingMode === "environment" ? "user" : "environment";
  await startScannerCamera();
}

function showScannerImage(blob, objectUrl = "") {
  if (scannerRecognitionActive) {
    scannerRecognitionToken += 1;
    scannerRecognitionActive = false;
    discardScannerImageWorker(new Error("The scan image was replaced."));
    discardScannerWorker();
  }
  if (scannerImageObjectUrl) URL.revokeObjectURL(scannerImageObjectUrl);
  revokeScannerPipelineUrls();
  scannerImageBlob = blob;
  scannerImageObjectUrl = objectUrl || URL.createObjectURL(blob);
  scannerImageDimensions = null;
  scannerImageDecodeMs = null;
  scannerDebugState = null;
  scannerPerformance = null;
  scannerCandidateList = [];
  scannerOcrMatches = [];
  clearScannerMatch();
  document.getElementById("scannerSearch").value = "";
  document.getElementById("scannerOcrText").hidden = true;
  document.getElementById("scannerMatches").innerHTML =
    `<p class="empty">Preparing the image for OCR…</p>`;
  const preview = document.getElementById("scannerCapturedImage");
  const imageDecodeStartedAt = performance.now();
  preview.onload = () => {
    scannerImageDimensions = {
      width: preview.naturalWidth,
      height: preview.naturalHeight
    };
    scannerImageDecodeMs = performance.now() - imageDecodeStartedAt;
  };
  preview.onerror = () => {
    scannerImageDecodeMs = performance.now() - imageDecodeStartedAt;
  };
  preview.src = scannerImageObjectUrl;
  preview.hidden = false;
  document.getElementById("scannerVideo").hidden = true;
  document.getElementById("scannerGuide").hidden = true;
  document.getElementById("scannerPlaceholder").hidden = true;
  document.getElementById("scannerRetake").hidden = false;
  document.getElementById("scannerCancelCapture").hidden = false;
  document.getElementById("scannerNext").hidden = true;
  document.getElementById("scannerRetry").disabled = false;
  updateScannerDebugView();
}

async function captureScannerFrame() {
  const video = document.getElementById("scannerVideo");
  if (!scannerCameraStream || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    setScannerStatus("The camera preview is not ready yet. Wait a moment and try again.", true);
    return;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The camera image could not be captured.");
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        imageBlob => imageBlob
          ? resolve(imageBlob)
          : reject(new Error("The camera image could not be encoded.")),
        "image/jpeg",
        0.92
      );
    });
    canvas.width = 0;
    canvas.height = 0;
    showScannerImage(blob);
    stopCardScanner();
    setScannerStatus("Card captured. Reading text on this device…");
    void recognizeScannerImage();
  } catch (error) {
    console.error("Unable to capture the card image:", error);
    setScannerStatus("The card image could not be captured. Try again or upload an image.", true);
  }
}

async function handleScannerUpload(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    setScannerStatus("Choose a valid image file.", true);
    return;
  }
  if (file.size > SCANNER_MAX_IMAGE_BYTES) {
    setScannerStatus("That image is larger than 15 MB. Choose a smaller image.", true);
    return;
  }

  const wasRecognizing = scannerRecognitionActive;
  const uploadToken = ++scannerUploadToken;
  scannerRecognitionToken += 1;
  scannerRecognitionActive = false;
  discardScannerImageWorker(new Error("The previous image was replaced."));
  if (wasRecognizing) discardScannerWorker();
  stopCardScanner();
  document.getElementById("scannerPreprocessMode").disabled = false;
  document.getElementById("scannerRetry").disabled = true;
  updateScannerProgress(0, "Loading image…");
  setScannerStatus("Loading the selected image on this device.");
  try {
    if (uploadToken !== scannerUploadToken) return;
    stopCardScanner();
    showScannerImage(file);
    setScannerStatus("Image loaded. Preparing local OCR.");
    void recognizeScannerImage();
  } catch (error) {
    if (uploadToken !== scannerUploadToken) return;
    console.error("Unable to read the uploaded card image:", error);
    updateScannerProgress(null, "");
    document.getElementById("scannerRetry").disabled = !scannerImageBlob;
    setScannerStatus(
      error?.message || "This image could not be opened. Try another image or use the camera.",
      true
    );
  }
}

async function scannerRecognizeRegion(worker, canvas, pageSegMode, whitelist) {
  const result = await withScannerTimeout((async () => {
    await worker.setParameters({
      tessedit_pageseg_mode: String(pageSegMode),
      tessedit_char_whitelist: whitelist,
      user_defined_dpi: "300"
    });
    return worker.recognize(canvas);
  })(), SCANNER_OCR_TIMEOUT, "OCR recognition timed out after 45 seconds.");
  return {
    text: String(result?.data?.text || "").trim(),
    confidence: Number.isFinite(result?.data?.confidence)
      ? Math.max(0, Math.min(100, Number(result.data.confidence)))
      : null
  };
}

function scannerCorrectNameText(value) {
  return String(value || "")
    .replace(/[|]/g, "I")
    .replace(/\s+/g, " ")
    .trim();
}

function scannerCorrectCodeText(value, matches = []) {
  if (matches.length) return matches[0].printing.code;
  return String(value || "")
    .toUpperCase()
    .replace(/[|]/g, "I")
    .replace(/\s+/g, "")
    .trim();
}

function updateScannerDebugView() {
  const enabled = document.getElementById("scannerDebugToggle")?.checked || false;
  const panel = document.getElementById("scannerDebugPanel");
  if (!panel) return;
  panel.hidden = !enabled;
  if (!enabled) return;

  const images = [
    ["scannerDebugOriginal", scannerImageObjectUrl],
    ["scannerDebugResized", scannerPipelineState?.cardUrl],
    ["scannerDebugCard", scannerPipelineState?.processedUrl],
    ["scannerDebugName", scannerPipelineState?.nameUrl],
    ["scannerDebugCode", scannerPipelineState?.codeUrl],
    ["scannerDebugText", scannerPipelineState?.textUrl]
  ];
  images.forEach(([id, url]) => {
    const image = document.getElementById(id);
    if (url) image.src = url;
    else image.removeAttribute("src");
  });
  const state = scannerDebugState;
  document.getElementById("scannerDebugRaw").textContent = state
    ? `Name: ${state.rawName || "(none)"}\nSet code: ${state.rawCode || "(none)"}\nCard text: ${state.rawDescription || "(not run)"}\nRetry name: ${state.retryName || "(not run)"}\nRetry code: ${state.retryCode || "(not run)"}\nRetry card text: ${state.retryDescription || "(not run)"}`
    : "No OCR result yet.";
  document.getElementById("scannerDebugCorrected").textContent = state
    ? `Name: ${state.correctedName || "(none)"}\nSet code: ${state.correctedCode || "(none)"}\nCard text: ${state.correctedDescription?.replace(/\s+/g, " ").trim() || (state.descriptionConfidence === null ? "(not run)" : "(none)")}\nCard text OCR confidence: ${state.descriptionConfidence === null ? "not run" : `${Math.round(state.descriptionConfidence)}%`}\nName OCR confidence: ${Math.round(state.nameConfidence ?? 0)}%\nCode OCR confidence: ${Math.round(state.codeConfidence ?? 0)}%\nName preprocessing: ${state.nameMode}\nSet code preprocessing: ${state.codeMode}\nCard text preprocessing: ${state.textMode || "not run"}\nCard boundary: ${state.detected ? `detected (${Math.round((state.detectionConfidence || 0) * 100)}%)` : "center crop used"}`
    : "No corrected text yet.";
  const performance = scannerPerformance;
  document.getElementById("scannerDebugMetrics").textContent = performance
    ? `Original: ${performance.originalWidth} × ${performance.originalHeight}\nResized: ${performance.resizedWidth} × ${performance.resizedHeight}\nImage decode: ${Math.round(performance.decodeMs || 0)} ms\nBitmap transfer: ${Math.round(performance.bitmapMs || 0)} ms\nResize: ${Math.round(performance.resizeMs || 0)} ms\nCard region extraction: ${Math.round(performance.regionExtractionMs || 0)} ms\nPreprocessing: ${Math.round(performance.preprocessingMs || 0)} ms\nOCR: ${Math.round(performance.ocrMs || 0)} ms\nTotal: ${Math.round(performance.totalMs || 0)} ms`
    : "No image processing measurements yet.";
  document.getElementById("scannerDebugErrors").textContent =
    performance?.error || "No image processing or worker errors.";
  document.getElementById("scannerDebugCandidates").textContent = scannerCandidateList.length
    ? scannerCandidateList.map(match =>
      `${match.card.name} | score ${Math.round(match.score * 100)}% | name ${Math.round((match.nameScore || 0) * 100)}% | text ${Math.round((match.descriptionScore || 0) * 100)}% | code ${match.matchedCode || "—"}`
    ).join("\n")
    : "No candidates.";
}

function scannerOcrLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => {
      const normalized = scannerNormalizeText(line);
      return normalized.length >= 3 && normalized.length <= 48;
    });
}

function scannerEditDistanceAtMostOne(left, right) {
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (left.length > right.length) leftIndex += 1;
    else if (right.length > left.length) rightIndex += 1;
    else {
      leftIndex += 1;
      rightIndex += 1;
    }
  }
  if (leftIndex < left.length || rightIndex < right.length) edits += 1;
  return edits <= 1;
}

function findScannerCodes(text, allowFuzzy = false) {
  if (!scannerIndex) return [];
  const tokens = String(text || "").toUpperCase()
    .match(/[A-Z0-9]{2,10}(?:[-/ ][A-Z0-9]{2,10}){1,2}|[A-Z0-9]{5,16}/g) || [];
  const matches = new Map();
  const addEntries = (code, validity) => {
    (scannerIndex.byCode.get(code) || []).forEach(({ card, printing }) => {
      const key = `${card.id}|${code}`;
      if (!matches.has(key)) matches.set(key, {
        card,
        printing,
        codeValidity: validity,
        matchedCode: printing.code
      });
    });
  };

  for (const token of tokens) {
    const normalized = scannerNormalizeCode(token);
    if (!/[A-Z]/.test(normalized) || !/[0-9]/.test(normalized)) continue;
    if (scannerIndex.byCode.has(normalized)) {
      addEntries(normalized, 1);
      continue;
    }

    const separated = token.match(/^([A-Z0-9]{2,10})[-/ ]([A-Z0-9]{2,10})$/);
    if (separated) {
      const correctedSuffix = separated[2].replace(/O/g, "0").replace(/[IL]/g, "1");
      const corrected = scannerNormalizeCode(`${separated[1]}-${correctedSuffix}`);
      if (scannerIndex.byCode.has(corrected)) {
        addEntries(corrected, 0.94);
        continue;
      }
    }

    if (normalized.length >= 5) {
      scannerIndex.byCode.forEach((entries, code) => {
        if (code.endsWith(normalized)) {
          entries.forEach(({ card, printing }) => {
            const key = `${card.id}|${code}`;
            if (!matches.has(key)) matches.set(key, {
              card,
              printing,
              codeValidity: 0.8,
              matchedCode: printing.code
            });
          });
        }
      });
    }

    if (!allowFuzzy || normalized.length < 6) continue;
    scannerIndex.byCode.forEach((entries, code) => {
      if (!scannerEditDistanceAtMostOne(normalized, code)) return;
      entries.forEach(({ card, printing }) => {
        const key = `${card.id}|${code}`;
        if (!matches.has(key)) matches.set(key, {
          card,
          printing,
          codeValidity: 0.76,
          matchedCode: printing.code
        });
      });
    });
  }
  return [...matches.values()]
    .sort((left, right) => right.codeValidity - left.codeValidity)
    .slice(0, 12);
}

function rankScannerDescriptionMatches(text) {
  if (!scannerIndex?.byDescriptionToken || !text) return new Map();
  const queryTokens = [...new Set(scannerDescriptionTokens(text))]
    .filter(token => token.length >= 3 || /\d/.test(token))
    .sort((left, right) => {
      const leftFrequency = scannerIndex.byDescriptionToken.get(left)?.length ??
        scannerIndex.descriptionDocumentCount;
      const rightFrequency = scannerIndex.byDescriptionToken.get(right)?.length ??
        scannerIndex.descriptionDocumentCount;
      return leftFrequency - rightFrequency || right.length - left.length;
    })
    .slice(0, 24);
  if (queryTokens.length < 2) return new Map();

  const candidates = new Map();
  let totalWeight = 0;
  let usableTokens = 0;
  let fuzzyLookups = 0;
  queryTokens.forEach(queryToken => {
    let confidence = 1;
    let entries = scannerIndex.byDescriptionToken.get(queryToken);
    if (!entries &&
        !scannerIndex.frequentDescriptionTokens.has(queryToken) &&
        queryToken.length >= 5 &&
        fuzzyLookups < 8) {
      fuzzyLookups += 1;
      const alternatives = [];
      scannerIndex.byDescriptionToken.forEach((posting, token) => {
        if (Math.abs(token.length - queryToken.length) <= 1 &&
            scannerEditDistanceAtMostOne(queryToken, token)) {
          alternatives.push([token, posting]);
        }
      });
      if (alternatives.length === 1) {
        entries = alternatives[0][1];
        confidence = 0.72;
      }
    }
    if (!entries) return;

    const weight = Math.log(
      (scannerIndex.descriptionDocumentCount + 1) / (entries.length + 1)
    );
    if (weight <= 0) return;
    totalWeight += weight;
    usableTokens += 1;
    entries.forEach(card => {
      const id = String(card.id);
      const candidate = candidates.get(id) || {
        card,
        weight: 0,
        matchedTerms: 0
      };
      candidate.weight += weight * confidence;
      candidate.matchedTerms += 1;
      candidates.set(id, candidate);
    });
  });

  if (usableTokens < 2 || totalWeight <= 0) return new Map();
  return new Map([...candidates.entries()]
    .map(([id, candidate]) => [id, {
      score: Math.min(1, candidate.weight / totalWeight),
      matchedTerms: candidate.matchedTerms
    }])
    .filter(([, match]) => match.matchedTerms >= 2 && match.score >= 0.35)
    .sort((left, right) => right[1].score - left[1].score)
    .slice(0, 12));
}

function rankScannerMatches(
  nameText,
  codeText = "",
  nameConfidence = null,
  codeConfidence = null,
  descriptionText = ""
) {
  const lines = [
    ...scannerOcrLines(nameText),
    ...scannerOcrLines(scannerCorrectNameText(nameText))
  ];
  const codeMatches = findScannerCodes(`${codeText}\n${nameText}`, true);
  const descriptionMatches = rankScannerDescriptionMatches(descriptionText);
  const codeByCard = new Map();
  codeMatches.forEach(match => {
    if (!codeByCard.has(String(match.card.id))) {
      codeByCard.set(String(match.card.id), match);
    }
  });
  const nameScoreConfidence = nameConfidence === null ? 0.5 : nameConfidence / 100;
  const codeScoreConfidence = codeConfidence === null ? 0.5 : codeConfidence / 100;
  const results = scannerIndex.cards.map(card => {
    const nameScore = Math.max(0, ...lines.map(line =>
      scannerNameSimilarity(card.name, line)
    ));
    const codeMatch = codeByCard.get(String(card.id));
    const descriptionMatch = descriptionMatches.get(String(card.id));
    const score = codeMatch
      ? descriptionMatch
        ? 0.5 * codeMatch.codeValidity +
          0.14 * nameScore +
          0.18 * descriptionMatch.score +
          0.1 * nameScoreConfidence +
          0.08 * codeScoreConfidence
        : 0.58 * codeMatch.codeValidity +
          0.2 * nameScore +
          0.12 * nameScoreConfidence +
          0.1 * codeScoreConfidence
      : descriptionMatch
        ? 0.18 * nameScore +
          0.68 * descriptionMatch.score +
          0.14 * nameScoreConfidence
        : 0.72 * nameScore + 0.28 * nameScoreConfidence;
    return {
      card,
      matchedCode: codeMatch?.matchedCode || "",
      codeValidity: codeMatch?.codeValidity || 0,
      nameScore,
      descriptionScore: descriptionMatch?.score || 0,
      descriptionMatchedTerms: descriptionMatch?.matchedTerms || 0,
      nameConfidence,
      codeConfidence,
      databaseMatch: true,
      score
    };
  });

  return results
    .filter(result => result.score >= (
      result.codeValidity ? 0.35 :
        result.descriptionMatchedTerms >= 2 ? 0.25 : 0.45
    ))
    .sort((left, right) =>
      right.score - left.score ||
      right.codeValidity - left.codeValidity ||
      right.nameScore - left.nameScore
    )
    .slice(0, 8);
}

function updateScannerWorkerProgress(token, stage, progress) {
  if (token !== scannerRecognitionToken) return;
  const stages = {
    resizing: ["Resizing image…", "The worker is resizing the image."],
    extracting: ["Extracting card regions…", "The worker is extracting the card and text regions."],
    processing: ["Processing image…", "The worker is processing the selected image."]
  };
  const [label, status] = stages[stage] || ["Processing image…", "The worker is processing the selected image."];
  updateScannerProgress(progress, label);
  setScannerStatus(status);
}

async function processScannerSource(mode, token, onStage = () => {}) {
  onStage("image loading");
  const decodeStartedAt = performance.now();
  let bitmap;
  try {
    await getScannerImageDimensions();
    const resized = getScannerResizedDimensions(
      scannerImageDimensions.width,
      scannerImageDimensions.height
    );
    if (scannerPerformance) {
      scannerPerformance.originalWidth = scannerImageDimensions.width;
      scannerPerformance.originalHeight = scannerImageDimensions.height;
      scannerPerformance.resizedWidth = resized.width;
      scannerPerformance.resizedHeight = resized.height;
    }
    onStage("preprocessing");
    updateScannerProgress(0.08, "Initialising image worker…");
    setScannerStatus("Initialising the reusable image-processing worker.");
    const bitmapStartedAt = performance.now();
    bitmap = await loadScannerImageBitmap(document.getElementById("scannerCapturedImage"));
    const bitmapMs = performance.now() - bitmapStartedAt;
    const decodeMs = scannerImageDecodeMs ?? performance.now() - decodeStartedAt;
    scannerImageDimensions = { width: bitmap.width, height: bitmap.height };
    const result = await withScannerTimeout(
      requestScannerImageProcessing(
        bitmap,
        mode,
        (stage, progress) => updateScannerWorkerProgress(token, stage, progress)
      ),
      SCANNER_PREPROCESS_TIMEOUT,
      "Image processing timed out after 60 seconds."
    );
    return { result, decodeMs, bitmapMs };
  } catch (error) {
    if (error?.name === "TimeoutError") discardScannerImageWorker(error);
    throw error;
  } finally {
    try {
      bitmap?.close();
    } catch {
      // A transferred ImageBitmap is already owned and closed by the worker.
    }
  }
}

async function recognizeScannerImage() {
  if (!scannerImageBlob || scannerRecognitionActive) return;
  const recognitionToken = ++scannerRecognitionToken;
  const mode = document.getElementById("scannerPreprocessMode").value || "adaptive";
  const matches = document.getElementById("scannerMatches");
  const totalStartedAt = performance.now();
  scannerRecognitionStartedAt = totalStartedAt;
  const preview = document.getElementById("scannerCapturedImage");
  const originalWidth = scannerImageDimensions?.width || preview.naturalWidth || 0;
  const originalHeight = scannerImageDimensions?.height || preview.naturalHeight || 0;
  const initialResizedDimensions = getScannerResizedDimensions(originalWidth, originalHeight);
  let stage = "card catalog";
  scannerRecognitionActive = true;
  revokeScannerPipelineUrls();
  scannerDebugState = null;
  scannerCandidateList = [];
  scannerOcrMatches = [];
  scannerOcrConfidence = null;
  scannerPerformance = {
    originalWidth,
    originalHeight,
    resizedWidth: initialResizedDimensions.width,
    resizedHeight: initialResizedDimensions.height,
    decodeMs: 0,
    bitmapMs: 0,
    resizeMs: 0,
    regionExtractionMs: 0,
    preprocessingMs: 0,
    ocrMs: 0,
    totalMs: 0,
    error: ""
  };
  document.getElementById("scannerOcrText").hidden = true;
  document.getElementById("scannerOcrText").textContent = "";
  clearScannerMatch();
  matches.innerHTML = `<p class="empty">Preparing the image for OCR…</p>`;
  document.getElementById("scannerRetry").disabled = true;
  document.getElementById("scannerCancelProcessing").hidden = false;
  document.getElementById("scannerPreprocessMode").disabled = true;
  updateScannerDebugView();
  updateScannerProgress(0.02, "Loading card catalog…");
  setScannerStatus("Preparing the selected image locally. It is not uploaded.");

  try {
    await withScannerTimeout(
      buildScannerIndex(),
      SCANNER_OCR_LOAD_TIMEOUT,
      "The card catalog did not finish loading within 30 seconds."
    );
    if (recognitionToken !== scannerRecognitionToken) return;

    stage = "image loading";
    updateScannerProgress(0.04, "Loading image…");
    setScannerStatus("Decoding the original image locally.");
    try {
      const { result, decodeMs, bitmapMs } = await processScannerSource(
        mode,
        recognitionToken,
        currentStage => { stage = currentStage; }
      );
      if (recognitionToken !== scannerRecognitionToken) return;
      scannerPipelineState = createScannerPipelineState(result, mode);
      scannerPerformance = {
        ...scannerPerformance,
        ...result.dimensions,
        ...result.timings,
        decodeMs,
        bitmapMs
      };
    } catch (error) {
      if (mode !== "original") throw scannerImageProcessingError(error);
      const dimensions = await getScannerImageDimensions();
      if (recognitionToken !== scannerRecognitionToken) return;
      scannerImageDimensions = dimensions;
      scannerPipelineState = createScannerOriginalFallback(dimensions);
      scannerPerformance = {
        ...scannerPerformance,
        originalWidth: dimensions.width,
        originalHeight: dimensions.height,
        resizedWidth: dimensions.width,
        resizedHeight: dimensions.height,
        error: error?.message || "Worker image processing is unavailable."
      };
      setScannerStatus("Worker preprocessing is unavailable; OCR is using the original image.");
    }
    updateScannerDebugView();
    updateScannerProgress(0.25, "Image ready. Preparing OCR…");
    if (recognitionToken !== scannerRecognitionToken) return;

    stage = "OCR initialization";
    updateScannerProgress(0.28, "Loading OCR engine…");
    setScannerStatus("Loading the OCR engine in this browser.");
    const worker = await getScannerWorker();
    stage = "OCR";
    const ocrStartedAt = performance.now();
    updateScannerProgress(0.3, "Running OCR…");
    setScannerStatus("Recognising the card name locally.");
    const firstNamePass = await scannerRecognizeRegion(
      worker,
      scannerPipelineState.nameUrl,
      7,
      SCANNER_NAME_WHITELIST
    );
    if (recognitionToken !== scannerRecognitionToken) return;
    updateScannerProgress(0.46, "Recognising set code…");
    const firstCodePass = await scannerRecognizeRegion(
      worker,
      scannerPipelineState.codeUrl,
      7,
      SCANNER_CODE_WHITELIST
    );
    if (recognitionToken !== scannerRecognitionToken) return;

    let selectedNamePass = firstNamePass;
    let selectedCodePass = firstCodePass;
    let selectedDescriptionPass = null;
    let initialDescriptionPass = null;
    let descriptionOcrError = "";
    let retryName = "";
    let retryCode = "";
    let retryDescription = "";
    stage = "matching";
    updateScannerProgress(0.58, "Matching card against database…");
    setScannerStatus("Matching recognized text against the local card database.");
    let ranked = rankScannerMatches(
      selectedNamePass.text,
      selectedCodePass.text,
      selectedNamePass.confidence,
      selectedCodePass.confidence
    );
    const initialExactCode = findScannerCodes(selectedCodePass.text, false)
      .some(match => match.codeValidity === 1);
    const uncertain = !ranked.length ||
      ranked[0].score < 0.78 ||
      (selectedNamePass.confidence ?? 0) < 62 ||
      !initialExactCode ||
      (selectedCodePass.confidence ?? 0) < 58;
    const alternateMode = mode === "adaptive" ? "contrast" : "adaptive";
    let alternativeTextUrl = "";

    if (uncertain) {
      stage = "preprocessing";
      updateScannerProgress(0.62, "Reprocessing uncertain text…");
      const retryNameNeeded = (selectedNamePass.confidence ?? 0) < 68 ||
        !ranked.length ||
        (ranked[0].nameScore || 0) < 0.7;
      const retryCodeNeeded = !initialExactCode || (selectedCodePass.confidence ?? 0) < 65;
      if (retryNameNeeded || retryCodeNeeded) {
        try {
          const alternate = await processScannerSource(
            alternateMode,
            recognitionToken,
            currentStage => { stage = currentStage; }
          );
          if (recognitionToken !== scannerRecognitionToken) return;
          scannerPerformance.bitmapMs += alternate.bitmapMs;
          scannerPerformance.preprocessingMs += alternate.result.timings.preprocessingMs;
          scannerPerformance.resizeMs += alternate.result.timings.resizeMs;
          scannerPerformance.regionExtractionMs += alternate.result.timings.regionExtractionMs;
          const alternativeNameUrl = URL.createObjectURL(alternate.result.nameBlob);
          const alternativeCodeUrl = URL.createObjectURL(alternate.result.codeBlob);
          alternativeTextUrl = URL.createObjectURL(alternate.result.textBlob);
          scannerPipelineUrls.push(
            alternativeNameUrl,
            alternativeCodeUrl,
            alternativeTextUrl
          );
          stage = "OCR";
          if (retryNameNeeded) {
            updateScannerProgress(0.66, "Retrying card name OCR…");
            const alternativeNamePass = await scannerRecognizeRegion(
              worker,
              alternativeNameUrl,
              13,
              SCANNER_NAME_WHITELIST
            );
            retryName = alternativeNamePass.text;
            const alternativeMatches = rankScannerMatches(
              alternativeNamePass.text,
              selectedCodePass.text,
              alternativeNamePass.confidence,
              selectedCodePass.confidence
            );
            if ((alternativeMatches[0]?.score || 0) > (ranked[0]?.score || 0)) {
              selectedNamePass = alternativeNamePass;
              ranked = alternativeMatches;
              scannerPipelineState.nameUrl = alternativeNameUrl;
              scannerPipelineState.nameMode = alternateMode;
            }
          }
          if (retryCodeNeeded) {
            updateScannerProgress(0.72, "Retrying set code OCR…");
            const alternativeCodePass = await scannerRecognizeRegion(
              worker,
              alternativeCodeUrl,
              11,
              SCANNER_CODE_WHITELIST
            );
            retryCode = alternativeCodePass.text;
            const alternativeMatches = rankScannerMatches(
              selectedNamePass.text,
              alternativeCodePass.text,
              selectedNamePass.confidence,
              alternativeCodePass.confidence
            );
            if ((alternativeMatches[0]?.score || 0) > (ranked[0]?.score || 0)) {
              selectedCodePass = alternativeCodePass;
              ranked = alternativeMatches;
              scannerPipelineState.codeUrl = alternativeCodeUrl;
              scannerPipelineState.codeMode = alternateMode;
            }
          }
        } catch (error) {
          if (recognitionToken !== scannerRecognitionToken) return;
          const additionalError =
            `Additional OCR preprocessing failed: ${error?.message || "unknown worker error"}`;
          scannerPerformance.error = scannerPerformance.error
            ? `${scannerPerformance.error}\n${additionalError}`
            : additionalError;
          console.warn("Additional scanner preprocessing failed:", error);
        }
      }
    }

    const hasExactCode = findScannerCodes(selectedCodePass.text, false)
      .some(match => match.codeValidity === 1);
    const hasReliableName = (ranked[0]?.nameScore || 0) >= 0.82 &&
      (selectedNamePass.confidence ?? 0) >= 68;
    if (!hasExactCode && !hasReliableName &&
        scannerPipelineState.textUrl && !scannerPipelineState.fallback) {
      stage = "OCR";
      updateScannerProgress(0.78, "Reading card effect text…");
      setScannerStatus("Name and set code are uncertain. Reading the card text locally.");
      try {
        selectedDescriptionPass = await scannerRecognizeRegion(
          worker,
          scannerPipelineState.textUrl,
          6,
          SCANNER_TEXT_WHITELIST
        );
        initialDescriptionPass = selectedDescriptionPass;
        if (recognitionToken !== scannerRecognitionToken) return;
        const primaryDescriptionMatches = rankScannerDescriptionMatches(
          selectedDescriptionPass.text
        );
        const primaryTop = [...primaryDescriptionMatches.values()]
          .sort((left, right) =>
            right.score - left.score || right.matchedTerms - left.matchedTerms
          )[0];
        stage = "matching";
        updateScannerProgress(0.83, "Matching card text against database…");
        ranked = rankScannerMatches(
          selectedNamePass.text,
          selectedCodePass.text,
          selectedNamePass.confidence,
          selectedCodePass.confidence,
          selectedDescriptionPass.text
        );
        if (alternativeTextUrl &&
            ((selectedDescriptionPass.confidence ?? 0) < 90 ||
              (primaryTop?.score || 0) < 0.9)) {
          stage = "OCR";
          updateScannerProgress(0.86, `Retrying card text OCR with ${alternateMode}…`);
          const alternativeDescriptionPass = await scannerRecognizeRegion(
            worker,
            alternativeTextUrl,
            6,
            SCANNER_TEXT_WHITELIST
          );
          if (recognitionToken !== scannerRecognitionToken) return;
          const alternativeDescriptionMatches = rankScannerDescriptionMatches(
            alternativeDescriptionPass.text
          );
          const alternativeTop = [...alternativeDescriptionMatches.values()]
            .sort((left, right) =>
              right.score - left.score || right.matchedTerms - left.matchedTerms
            )[0];
          const quality = match => match
            ? match.score + Math.min(0.25, match.matchedTerms * 0.025)
            : 0;
          const primaryCardId = [...primaryDescriptionMatches.entries()]
            .sort((left, right) => right[1].score - left[1].score)[0]?.[0];
          const alternativeCardId = [...alternativeDescriptionMatches.entries()]
            .sort((left, right) => right[1].score - left[1].score)[0]?.[0];
          const sameCandidateHasMoreEvidence = primaryCardId &&
            primaryCardId === alternativeCardId &&
            alternativeTop?.matchedTerms >= (primaryTop?.matchedTerms || 0) + 2 &&
            alternativeTop.score >= (primaryTop?.score || 0) - 0.12;
          if (quality(alternativeTop) > quality(primaryTop) + 0.04 ||
              sameCandidateHasMoreEvidence) {
            selectedDescriptionPass = alternativeDescriptionPass;
            retryDescription = alternativeDescriptionPass.text;
            scannerPipelineState.textUrl = alternativeTextUrl;
            scannerPipelineState.textMode = alternateMode;
            ranked = rankScannerMatches(
              selectedNamePass.text,
              selectedCodePass.text,
              selectedNamePass.confidence,
              selectedCodePass.confidence,
              selectedDescriptionPass.text
            );
          } else {
            retryDescription = alternativeDescriptionPass.text;
          }
        }
        stage = "matching";
        updateScannerProgress(0.9, "Finalizing card matches…");
      } catch (error) {
        if (recognitionToken !== scannerRecognitionToken) return;
        if (error?.name === "TimeoutError") discardScannerWorker();
        descriptionOcrError = error?.message || "Unknown card-text OCR error.";
        const textError = `Card-text OCR failed: ${descriptionOcrError}`;
        scannerPerformance.error = scannerPerformance.error
          ? `${scannerPerformance.error}\n${textError}`
          : textError;
        console.warn("Card-text OCR failed; keeping existing scanner matches:", error);
        stage = "matching";
      }
    }

    scannerPerformance.ocrMs = performance.now() - ocrStartedAt;
    if (recognitionToken !== scannerRecognitionToken) return;
    scannerOcrConfidence = Math.round(
      ((selectedNamePass.confidence ?? 0) + (selectedCodePass.confidence ?? 0)) / 2
    );
    const codeMatches = findScannerCodes(selectedCodePass.text, true);
    scannerDebugState = {
      rawName: firstNamePass.text,
      rawCode: firstCodePass.text,
      rawDescription: initialDescriptionPass?.text || "",
      correctedDescription: selectedDescriptionPass?.text || "",
      retryName,
      retryCode,
      retryDescription,
      correctedName: scannerCorrectNameText(selectedNamePass.text),
      correctedCode: scannerCorrectCodeText(selectedCodePass.text, codeMatches),
      descriptionConfidence: selectedDescriptionPass?.confidence ?? null,
      mode: scannerPipelineState.mode,
      nameMode: scannerPipelineState.nameMode,
      codeMode: scannerPipelineState.codeMode,
      detected: scannerPipelineState.detected,
      nameConfidence: selectedNamePass.confidence,
      codeConfidence: selectedCodePass.confidence,
      textMode: selectedDescriptionPass
        ? scannerPipelineState.textMode || scannerPipelineState.mode
        : "not run"
    };
    const ocrText = document.getElementById("scannerOcrText");
    ocrText.textContent =
      `Card name: ${selectedNamePass.text || "No readable name"}\n` +
      `Set code: ${selectedCodePass.text || "No readable code"}\n` +
      `Card text: ${selectedDescriptionPass?.text || (selectedDescriptionPass ? "No readable card text" : "Not processed; name or set code was sufficient")}\n` +
      `Alternate card text: ${retryDescription || "Not processed"}\n` +
      `OCR confidence: name ${Math.round(selectedNamePass.confidence ?? 0)}%, code ${Math.round(selectedCodePass.confidence ?? 0)}%, text ${selectedDescriptionPass ? `${Math.round(selectedDescriptionPass.confidence ?? 0)}%` : "not run"}`;
    ocrText.hidden = false;

    let finalMatches = ranked;
    const hasStrongDescriptionMatch = ranked.some(match =>
      match.descriptionMatchedTerms >= 3 && match.descriptionScore >= 0.65
    );
    if (navigator.onLine !== false &&
        !ranked.some(match => match.codeValidity >= 0.94) &&
        !hasStrongDescriptionMatch &&
        (!ranked.length || ranked[0].score < 0.78)) {
      stage = "matching";
      setScannerStatus("Name match is uncertain. Comparing artwork for likely cards…");
      updateScannerProgress(0.84, "Matching card artwork…");
      try {
        const artworkImage = await loadShareImage(scannerPipelineState.resizedUrl);
        const artworkMatches = artworkImage
          ? await rankScannerArtworkMatches(artworkImage, ranked)
          : [];
        if (recognitionToken !== scannerRecognitionToken) return;
        if (artworkMatches.length) finalMatches = artworkMatches;
      } catch (error) {
        console.warn("Artwork comparison was unavailable:", error);
      }
    }
    scannerOcrMatches = finalMatches.map(match => ({
      ...match,
      ocrConfidence: scannerOcrConfidence,
      descriptionConfidence: selectedDescriptionPass?.confidence ?? null,
      source: match.source || "ocr"
    }));
    scannerPerformance.totalMs = performance.now() - totalStartedAt;
    renderScannerMatches(scannerOcrMatches);
    updateScannerDebugView();
    const outcome = ranked.length
      ? ranked[0].codeValidity >= 1
        ? `Exact set code ${ranked[0].matchedCode} found. Confirm the card and printing below.`
        : ranked[0].codeValidity
          ? `Possible set code ${ranked[0].matchedCode} found. Check the card and select its exact printing.`
          : ranked[0].descriptionMatchedTerms >= 2
            ? "Possible card-text matches found. Check the card and choose the correct printing."
            : "Possible name matches found. Check the card and choose the correct printing."
      : "No reliable match was found. Search the local catalog manually.";
    const fallbackNotice = scannerPipelineState.fallback
      ? "Worker preprocessing was unavailable; OCR used the original image. "
      : "";
    const descriptionErrorNotice = descriptionOcrError
      ? `Card-text OCR failed (${descriptionOcrError}); other matches are still shown. `
      : "";
    if (ranked.length) {
      setScannerStatus(`${fallbackNotice}${descriptionErrorNotice}${outcome}`);
    } else {
      setScannerStatus(`${fallbackNotice}${descriptionErrorNotice}${outcome}`, true);
    }
  } catch (error) {
    if (recognitionToken !== scannerRecognitionToken) return;
    console.error(
      error?.name === "ScannerImageProcessingError"
        ? "Card image processing failed:"
        : "Card OCR failed:",
      error
    );
    if (error?.name === "TimeoutError" && (stage === "OCR" || stage === "OCR initialization")) {
      discardScannerWorker();
    }
    scannerPerformance.error = error?.message || "Unknown scanner error.";
    scannerPerformance.totalMs = performance.now() - totalStartedAt;
    if (error?.name === "ScannerImageProcessingError") {
      setScannerStatus(
        `Image processing failed: ${error.message} The original image is preserved; choose Original image or another method, then retry.`,
        true
      );
      matches.innerHTML = `<p class="empty">Preprocessing failed. Your image is preserved. Choose another method or Original image, then retry.</p>`;
    } else if (stage === "OCR" || stage === "OCR initialization") {
      setScannerStatus(
        navigator.onLine === false
          ? `OCR failed: resources are not cached for offline use. Reconnect or search manually. ${error?.message || ""}`
          : `OCR failed: ${error?.message || "Try a clearer image or search manually."}`,
        true
      );
      matches.innerHTML = `<p class="empty">OCR did not complete. Your image is preserved; retry OCR or use manual search.</p>`;
    } else {
      setScannerStatus(`Unable to prepare image or card data: ${error?.message || "Try again."}`, true);
      matches.innerHTML = `<p class="empty">Preparation did not complete. Your image is preserved; retry or use manual search.</p>`;
    }
  } finally {
    if (recognitionToken === scannerRecognitionToken) {
      scannerRecognitionActive = false;
      document.getElementById("scannerPreprocessMode").disabled = false;
      document.getElementById("scannerCancelProcessing").hidden = true;
      updateScannerProgress(null, "");
      document.getElementById("scannerRetry").disabled = !scannerImageBlob;
      updateScannerDebugView();
    }
  }
}

function cancelScannerProcessing() {
  if (!scannerRecognitionActive) return;
  scannerRecognitionToken += 1;
  scannerRecognitionActive = false;
  discardScannerImageWorker(new Error("Image processing was cancelled."));
  discardScannerWorker();
  scannerPerformance = scannerPerformance || {};
  scannerPerformance.error = "Processing was cancelled by the user.";
  scannerPerformance.totalMs = scannerRecognitionStartedAt
    ? performance.now() - scannerRecognitionStartedAt
    : 0;
  document.getElementById("scannerPreprocessMode").disabled = false;
  document.getElementById("scannerCancelProcessing").hidden = true;
  document.getElementById("scannerRetry").disabled = !scannerImageBlob;
  updateScannerProgress(null, "");
  document.getElementById("scannerMatches").innerHTML =
    `<p class="empty">Processing cancelled. The original image is preserved; retry or choose another preprocessing method.</p>`;
  setScannerStatus("Processing cancelled. The original image is preserved; you can retry.");
  updateScannerDebugView();
}

function retryScannerOcr() {
  if (!scannerImageBlob || scannerRecognitionActive) return;
  void recognizeScannerImage();
}

function renderScannerMatches(matches) {
  scannerCandidateList = matches;
  const container = document.getElementById("scannerMatches");
  if (!matches.length) {
    container.innerHTML = `<p class="empty">No cards matched. Try another image or search by name, set code, card ID, or archetype.</p>`;
    updateScannerDebugView();
    return;
  }
  container.innerHTML = matches.map((match, index) => {
    const printing = match.matchedCode ||
      getCardPrintings(match.card)[0]?.code ||
      "Printing not identified";
    const score = Math.round(match.score * 100);
    const badge = match.source === "manual"
      ? "Manual"
      : match.source === "artwork"
        ? `Visual ~${score}%`
        : match.codeValidity >= 1
          ? `Code ~${score}%`
          : match.codeValidity
            ? `Fuzzy code ~${score}%`
            : match.descriptionMatchedTerms >= 2 && match.descriptionScore > match.nameScore
              ? `Text ~${Math.round(match.descriptionScore * 100)}%`
              : `Name ~${score}%`;
    return `
      <button type="button" class="scanner-match" data-scanner-candidate="${index}">
        <img src="${escapeHtml(getCardImageWithFallback(match.card))}" alt="" loading="lazy">
        <span>
          <strong>${escapeHtml(match.card.name)}</strong>
          <small>${escapeHtml(printing)}</small>
        </span>
        <span class="pill">${escapeHtml(badge)}</span>
      </button>`;
  }).join("");
  updateScannerDebugView();
}

function searchScannerCards() {
  const query = document.getElementById("scannerSearch").value.trim();
  clearScannerMatch();
  if (!query) {
    renderScannerMatches(scannerOcrMatches);
    return;
  }
  if (!scannerIndex) {
    setScannerStatus("The local card catalog is still loading.", true);
    return;
  }
  const queryKey = scannerNormalizeText(query);
  const normalizedCode = scannerNormalizeCode(query);
  if (!queryKey) {
    renderScannerMatches([]);
    return;
  }
  let results = [];

  const exactIdMatches = scannerIndex.byId.get(query.trim().toLowerCase()) || [];
  if (exactIdMatches.length) {
    results = exactIdMatches.map(card => ({
      card,
      score: 1,
      source: "manual"
    }));
    renderScannerMatches(results.slice(0, 8));
    return;
  }

  const exactCodeMatches = scannerIndex.byCode.get(normalizedCode) || [];
  if (exactCodeMatches.length) {
    const uniqueCards = new Map();
    exactCodeMatches.forEach(({ card, printing }) => {
      if (!uniqueCards.has(String(card.id))) uniqueCards.set(String(card.id), { card, printing });
    });
    results = [...uniqueCards.values()].map(({ card, printing }) => ({
        card,
        score: 1,
        matchedCode: printing.code,
        source: "manual"
      }));
  } else {
    const codeMatches = new Map();
    if (normalizedCode.length >= 3) {
      scannerIndex.byCode.forEach((entries, code) => {
        if (!code.includes(normalizedCode)) return;
        entries.forEach(({ card, printing }) => {
          if (!codeMatches.has(String(card.id))) {
            codeMatches.set(String(card.id), {
              card,
              score: 0.9 + Math.min(0.09, normalizedCode.length / code.length * 0.09),
              matchedCode: printing.code,
              source: "manual"
            });
          }
        });
      });
    }

    if (codeMatches.size) {
      results = [...codeMatches.values()];
    } else {
      const nameResults = [...scannerIndex.byName.entries()]
        .map(([name, card]) => ({
          card,
          score: name === queryKey ? 1 :
            name.includes(queryKey) ? Math.min(0.98, queryKey.length / name.length) :
              scannerNameSimilarity(name, queryKey),
          source: "manual"
        }))
        .filter(match => match.score >= 0.25)
        .slice(0, 8);
      const archetypeResults = [...scannerIndex.byArchetype.entries()]
        .filter(([archetype]) => archetype.includes(queryKey))
        .flatMap(([archetype, cards]) => cards.map(card => ({
          card,
          score: archetype === queryKey
            ? 0.96
            : Math.min(0.9, 0.65 + queryKey.length / archetype.length * 0.25),
          source: "manual"
        })));
      const byCard = new Map();
      [...nameResults, ...archetypeResults].forEach(match => {
        const key = String(match.card.id);
        if (!byCard.has(key) || byCard.get(key).score < match.score) {
          byCard.set(key, match);
        }
      });
      results = [...byCard.values()]
        .sort((left, right) => right.score - left.score)
        .slice(0, 8);
    }
  }
  renderScannerMatches(results.slice(0, 8));
}

function selectScannerCandidate(index) {
  const match = scannerCandidateList[index];
  if (!match) return;
  scannerSelectedMatch = match;
  const card = match.card;
  const printings = getCardPrintings(card);
  const selected = document.getElementById("scannerSelectedCard");
  document.getElementById("scannerSelectedName").textContent = card.name;
  const score = document.getElementById("scannerSelectedScore");
  if (match.source === "manual") {
    score.textContent = "Manual selection";
  } else {
    const basis = match.source === "artwork"
      ? "Artwork"
      : match.codeValidity >= 1
        ? "Exact set code"
        : match.codeValidity
          ? "Likely set code"
          : match.descriptionMatchedTerms >= 2 &&
              match.descriptionScore > match.nameScore
            ? "Card text"
            : "Card name";
    score.textContent =
      `${basis} · match ${Math.round(match.score * 100)}% · ` +
      `name ${Math.round(match.nameScore * 100)}% · ` +
      `set code ${Math.round(match.codeValidity * 100)}% · ` +
      `OCR name ${Math.round(match.nameConfidence ?? 0)}% / code ${Math.round(match.codeConfidence ?? 0)}%` +
      `${match.descriptionConfidence === null ? "" : ` / text ${Math.round(match.descriptionConfidence)}%`}`;
  }
  document.getElementById("scannerSelectedPreview").innerHTML =
    `<img src="${escapeHtml(getCardImageWithFallback(card))}" alt="${escapeHtml(card.name)}">`;
  const printingSelect = document.getElementById("scannerPrinting");
  printingSelect.innerHTML = printings.length
    ? printings.map((printing, printingIndex) => `
        <option value="${printingIndex}">
          ${escapeHtml(printing.code)} · ${escapeHtml(printing.setName || "Unknown set")} ·
          ${escapeHtml(printing.rarity || "Unknown rarity")} (${escapeHtml(printing.region)})
        </option>`).join("")
    : `<option value="">No printing information available</option>`;
  const matchingPrinting = match.matchedCode
    ? printings.findIndex(printing =>
      scannerNormalizeCode(printing.code) === scannerNormalizeCode(match.matchedCode)
    )
    : -1;
  if (matchingPrinting >= 0) printingSelect.value = String(matchingPrinting);
  document.getElementById("scannerViewRulings").onclick = () => showRulingsForCard(card);
  document.getElementById("scannerQueueButton").disabled = printings.length === 0;
  selected.hidden = false;
}

function updateScannerSelectedPrinting() {
  if (!scannerSelectedMatch) return;
  const index = Number(document.getElementById("scannerPrinting").value);
  const printing = getCardPrintings(scannerSelectedMatch.card)[index];
  if (!printing) return;
  scannerSelectedMatch.printing = printing;
}

function queueSelectedScannerCard() {
  if (!scannerSelectedMatch) return;
  const card = scannerSelectedMatch.card;
  const printings = getCardPrintings(card);
  const printing = printings[Number(document.getElementById("scannerPrinting").value)];
  const quantity = Number(document.getElementById("scannerQueueQuantity").value);
  if (!printing || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
    setScannerStatus("Choose an exact printing and a whole-number quantity from 1 to 999.", true);
    return;
  }
  const key = scannerQueueIdentity(card, printing);
  if (scannerQueue.some(item => scannerQueueIdentity(item.card, item.printing) === key)) {
    setScannerStatus("That card and printing are already queued. Adjust its quantity below instead.", true);
    return;
  }
  scannerQueue.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    card,
    printing,
    quantity,
    score: scannerSelectedMatch.score,
    source: scannerSelectedMatch.source
  });
  document.getElementById("scannerQueueQuantity").value = "1";
  document.getElementById("scannerNext").hidden = false;
  renderScannerQueue();
  setScannerStatus(`${card.name} added to the temporary scan queue. Nothing has been saved yet.`);
}

function scannerQueueIdentity(card, printing) {
  return [
    String(card?.id || ""),
    String(printing?.region || ""),
    scannerNormalizeCode(printing?.code),
    String(printing?.rarity || "")
  ].join("|");
}

function handleScannerQueueChange(event) {
  const row = event.target.closest("[data-scanner-queue-id]");
  if (!row) return;
  const item = scannerQueue.find(entry => entry.id === row.dataset.scannerQueueId);
  if (!item) return;
  if (event.target.matches("[data-queue-quantity]")) {
    const quantity = Number(event.target.value);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
      event.target.value = String(item.quantity);
      setScannerStatus("Queue quantity must be a whole number from 1 to 999.", true);
      return;
    }
    item.quantity = quantity;
  } else if (event.target.matches("[data-queue-printing]")) {
    const replacement = getCardPrintings(item.card)[Number(event.target.value)];
    if (!replacement) return;
    const duplicate = scannerQueue.some(entry =>
      entry.id !== item.id &&
      scannerQueueIdentity(entry.card, entry.printing) === scannerQueueIdentity(item.card, replacement)
    );
    if (duplicate) {
      setScannerStatus("That exact card and printing are already in the queue.", true);
      renderScannerQueue();
      return;
    }
    item.printing = replacement;
  }
  renderScannerQueue();
}

function handleScannerQueueClick(event) {
  const button = event.target.closest("[data-remove-queue-item]");
  if (!button) return;
  scannerQueue = scannerQueue.filter(item => item.id !== button.dataset.removeQueueItem);
  renderScannerQueue();
}

function renderScannerQueue() {
  const queue = document.getElementById("scannerQueue");
  const count = scannerQueue.reduce((sum, item) => sum + item.quantity, 0);
  document.getElementById("scannerQueueCount").textContent = `${count} ${count === 1 ? "card" : "cards"}`;
  document.getElementById("scannerSaveButton").disabled = scannerQueue.length === 0;
  if (!scannerQueue.length) {
    queue.innerHTML = `<p class="empty">Your confirmed cards will appear here.</p>`;
    return;
  }
  queue.innerHTML = scannerQueue.map(item => {
    const printings = getCardPrintings(item.card);
    const selectedIndex = printings.findIndex(printing =>
      scannerQueueIdentity(item.card, printing) === scannerQueueIdentity(item.card, item.printing)
    );
    return `
      <article class="scanner-queue-item" data-scanner-queue-id="${escapeHtml(item.id)}">
        <img src="${escapeHtml(getCardImageWithFallback(item.card))}" alt="" loading="lazy">
        <div class="scanner-queue-card">
          <strong>${escapeHtml(item.card.name)}</strong>
          <small>${escapeHtml(item.printing.code)} · ${escapeHtml(item.printing.setName || "Unknown set")} · ${escapeHtml(item.printing.region)}</small>
          <label>Exact printing
            <select data-queue-printing>
              ${printings.map((printing, index) => `
                <option value="${index}" ${index === selectedIndex ? "selected" : ""}>
                  ${escapeHtml(printing.code)} · ${escapeHtml(printing.rarity || "Unknown rarity")} (${escapeHtml(printing.region)})
                </option>`).join("")}
            </select>
          </label>
        </div>
        <label class="scanner-queue-quantity">Quantity
          <input type="number" min="1" max="999" step="1" value="${item.quantity}" data-queue-quantity>
        </label>
        <button type="button" class="btn scanner-remove-item" data-remove-queue-item="${escapeHtml(item.id)}" aria-label="Remove ${escapeHtml(item.card.name)} from scan queue">Remove</button>
      </article>`;
  }).join("");
}

async function saveScannerQueue() {
  if (!scannerQueue.length) return;
  const binderId = document.getElementById("scannerDestination").value;
  const binder = binders.find(item => item.id === binderId);
  if (!binder) {
    setScannerStatus("Choose a valid destination binder before saving.", true);
    return;
  }
  const isPurchase = document.getElementById("scannerAcquisitionMode").value === "purchase";
  const price = isPurchase ? Number(document.getElementById("scannerUnitPrice").value) : 0;
  if (!Number.isFinite(price) || price < 0) {
    setScannerStatus("Enter a non-negative price per copy.", true);
    return;
  }
  const destination = getBinderDestination(binder.id);
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
  const seller = document.getElementById("scannerSeller").value.trim() || "—";
  const additions = scannerQueue.map((item, index) => {
    const printing = item.printing;
    const set = printing.code || printing.set || "Unknown set";
    const rarity = printing.rarity || "Unknown rarity";
    return {
      id: window.crypto?.randomUUID
        ? window.crypto.randomUUID()
        : `scanner-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 10)}`,
      cardId: item.card.id,
      card: item.card.name,
      image: getCardImageWithFallback(item.card),
      sourceName: "Card Scanner",
      acquisitionType: isPurchase ? "purchase" : "binder",
      printing: `${set} · ${rarity}`,
      printingCode: printing.code || "",
      setName: printing.setName || "",
      region: printing.region || "",
      set,
      rarity,
      destination,
      binderId: binder.id,
      copyBinderIds: Array(item.quantity).fill(binder.id),
      copyDestinations: Array(item.quantity).fill(destination),
      deckQuantityAdded: 0,
      qty: item.quantity,
      price,
      total: item.quantity * price,
      date,
      seller: isPurchase ? seller : "—"
    };
  });

  try {
    const nextPurchases = [...additions, ...purchases];
    localStorage.setItem("ygoPurchases", JSON.stringify(nextPurchases));
    purchases = nextPurchases;
  } catch (error) {
    console.error("Unable to save scanned cards:", error);
    setScannerStatus("The scan queue could not be saved. Check available browser storage; your queue is still intact.", true);
    return;
  }

  scannerQueue = [];
  renderScannerQueue();
  renderDashboard();
  renderCollection();
  renderSpending();
  cancelScannerCapture();
  document.getElementById("scannerNext").hidden = false;
  setScannerStatus(
    isPurchase
      ? `Recorded ${additions.length} scanned ${additions.length === 1 ? "printing" : "printings"} as purchases in ${binder.name}. Scan the next card when ready.`
      : `Added ${additions.length} scanned ${additions.length === 1 ? "printing" : "printings"} to ${binder.name}. Scan the next card when ready.`
  );
}

async function cancelScannerSession() {
  stopCardScanner();
  if (scannerQueue.length) {
    const accepted = await showAppConfirm(
      "Discard the unsaved scan queue and return to your collection?",
      "Cancel scan session"
    );
    if (!accepted) return;
  }
  scannerQueue = [];
  renderScannerQueue();
  cancelScannerCapture();
  showPage("collection");
}

function clearScannerMatch() {
  scannerSelectedMatch = null;
  document.getElementById("scannerSelectedCard").hidden = true;
}

function cancelScannerCapture() {
  stopCardScanner();
  const wasProcessing = scannerRecognitionActive;
  scannerRecognitionToken += 1;
  scannerUploadToken += 1;
  scannerRecognitionActive = false;
  if (wasProcessing) {
    discardScannerImageWorker(new Error("The scan was cancelled."));
    discardScannerWorker();
  }
  document.getElementById("scannerPreprocessMode").disabled = false;
  document.getElementById("scannerCancelProcessing").hidden = true;
  scannerImageBlob = null;
  scannerImageDimensions = null;
  scannerImageDecodeMs = null;
  revokeScannerPipelineUrls();
  scannerDebugState = null;
  scannerOcrConfidence = null;
  scannerPerformance = null;
  document.getElementById("scannerRetry").disabled = true;
  const preview = document.getElementById("scannerCapturedImage");
  preview.hidden = true;
  preview.onload = null;
  preview.onerror = null;
  preview.removeAttribute("src");
  document.getElementById("scannerVideo").hidden = true;
  document.getElementById("scannerStartCamera").textContent = "Start camera";
  document.getElementById("scannerPlaceholder").hidden = false;
  document.getElementById("scannerGuide").hidden = true;
  document.getElementById("scannerRetake").hidden = true;
  document.getElementById("scannerCancelCapture").hidden = true;
  document.getElementById("scannerNext").hidden = true;
  document.getElementById("scannerOcrText").hidden = true;
  document.getElementById("scannerOcrText").textContent = "";
  document.getElementById("scannerSearch").value = "";
  document.getElementById("scannerMatches").innerHTML =
    `<p class="empty">Capture or upload a card to see likely matches, or search by name or set code.</p>`;
  scannerCandidateList = [];
  scannerOcrMatches = [];
  clearScannerMatch();
  updateScannerProgress(null, "");
  if (scannerImageObjectUrl) {
    URL.revokeObjectURL(scannerImageObjectUrl);
    scannerImageObjectUrl = "";
  }
  updateScannerDebugView();
  setScannerStatus("Camera is off. You can also upload a card image.");
}

function retakeScannerImage() {
  cancelScannerCapture();
  void startScannerCamera();
}

function startNextScannerCard() {
  cancelScannerCapture();
  void startScannerCamera();
}

document.getElementById("scannerMatches")
  ?.addEventListener("click", event => {
    const button = event.target.closest("[data-scanner-candidate]");
    if (!button) return;
    selectScannerCandidate(Number(button.dataset.scannerCandidate));
  });

window.addEventListener("pagehide", () => {
  stopCardScanner();
  closeCardScannerWorkers();
});
window.addEventListener("beforeunload", () => {
  stopCardScanner();
  closeCardScannerWorkers();
});

Object.assign(window, {
  prepareCardScanner,
  stopCardScanner,
  closeCardScannerWorkers,
  startScannerCamera,
  switchScannerCamera,
  captureScannerFrame,
  retryScannerOcr,
  retakeScannerImage,
  cancelScannerCapture,
  startNextScannerCard,
  queueSelectedScannerCard,
  saveScannerQueue,
  cancelScannerSession
});

if (currentAppPage === "scanner") void prepareCardScanner();
