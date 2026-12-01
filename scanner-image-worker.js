const MAX_IMAGE_SIDE = 1600;
const CARD_RATIO = 2.5 / 3.5;

function reportProgress(id, stage, progress) {
  self.postMessage({ id, type: "progress", stage, progress });
}

function clamp(value) {
  return Math.max(0, Math.min(255, value));
}

function preprocessPixels(imageData, mode) {
  if (mode === "original") return;

  const { data, width, height } = imageData;
  const length = width * height;
  if (mode === "adaptive") {
    const stride = width + 1;
    const integral = new Uint32Array(stride * (height + 1));
    for (let y = 0; y < height; y += 1) {
      let rowSum = 0;
      const sourceRow = y * width * 4;
      const integralRow = (y + 1) * stride;
      const previousRow = y * stride;
      for (let x = 0; x < width; x += 1) {
        const offset = sourceRow + x * 4;
        const gray = Math.round(
          data[offset] * 0.299 +
          data[offset + 1] * 0.587 +
          data[offset + 2] * 0.114
        );
        rowSum += gray;
        integral[integralRow + x + 1] = integral[previousRow + x + 1] + rowSum;
      }
    }

    const radius = Math.max(8, Math.min(31, Math.round(Math.min(width, height) * 0.025)));
    for (let y = 0; y < height; y += 1) {
      const top = Math.max(0, y - radius);
      const bottom = Math.min(height, y + radius + 1);
      const row = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const left = Math.max(0, x - radius);
        const right = Math.min(width, x + radius + 1);
        const sum =
          integral[bottom * stride + right] -
          integral[top * stride + right] -
          integral[bottom * stride + left] +
          integral[top * stride + left];
        const area = (bottom - top) * (right - left);
        const offset = row + x * 4;
        const gray = Math.round(
          data[offset] * 0.299 +
          data[offset + 1] * 0.587 +
          data[offset + 2] * 0.114
        );
        const value = gray < sum / area - 9 ? 0 : 255;
        data[offset] = value;
        data[offset + 1] = value;
        data[offset + 2] = value;
      }
    }
    return;
  }

  for (let offset = 0; offset < length * 4; offset += 4) {
    const gray = Math.round(
      data[offset] * 0.299 +
      data[offset + 1] * 0.587 +
      data[offset + 2] * 0.114
    );
    const value = mode === "contrast"
      ? clamp(gray * 1.8 - 18)
      : gray;
    data[offset] = value;
    data[offset + 1] = value;
    data[offset + 2] = value;
  }
}

function makeCardCanvas(source, width, height) {
  let cropWidth = width;
  let cropHeight = height;
  if (cropWidth / cropHeight > CARD_RATIO) {
    cropWidth = cropHeight * CARD_RATIO;
  } else {
    cropHeight = cropWidth / CARD_RATIO;
  }
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(cropWidth)),
    Math.max(1, Math.round(cropHeight))
  );
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("The image worker could not create a processing canvas.");
  context.drawImage(
    source,
    (width - cropWidth) / 2,
    (height - cropHeight) / 2,
    cropWidth,
    cropHeight,
    0,
    0,
    canvas.width,
    canvas.height
  );
  return canvas;
}

async function canvasBlob(canvas) {
  return canvas.convertToBlob({ type: "image/png" });
}

async function makeProcessedBlob(sourceCanvas, mode) {
  if (mode === "original") return canvasBlob(sourceCanvas);
  const canvas = new OffscreenCanvas(sourceCanvas.width, sourceCanvas.height);
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The image worker could not create a processing canvas.");
    context.drawImage(sourceCanvas, 0, 0);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    preprocessPixels(imageData, mode);
    context.putImageData(imageData, 0, 0);
    return await canvasBlob(canvas);
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

async function makeRegionBlob(cardCanvas, rect, mode) {
  const x = Math.round(cardCanvas.width * rect.x);
  const y = Math.round(cardCanvas.height * rect.y);
  const sourceWidth = Math.max(1, Math.round(cardCanvas.width * rect.width));
  const sourceHeight = Math.max(1, Math.round(cardCanvas.height * rect.height));
  const scale = Math.min(1600 / sourceWidth, Math.max(1, 700 / sourceWidth));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.min(1600, Math.round(sourceWidth * scale))),
    Math.max(1, Math.round(sourceHeight * scale))
  );
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The image worker could not create a text-region canvas.");
    context.drawImage(
      cardCanvas,
      x,
      y,
      sourceWidth,
      sourceHeight,
      0,
      0,
      canvas.width,
      canvas.height
    );
    if (mode !== "original") {
      const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
      preprocessPixels(imageData, mode);
      context.putImageData(imageData, 0, 0);
    }
    return await canvasBlob(canvas);
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

async function processImage(id, bitmap, mode) {
  const startedAt = performance.now();
  let resizedCanvas;
  let cardCanvas;
  try {
    if (typeof OffscreenCanvas !== "function") {
      throw new Error("This browser does not support worker canvas processing. Choose Original image to retry OCR.");
    }
    if (!["original", "grayscale", "contrast", "adaptive"].includes(mode)) {
      throw new Error("Choose a supported image-processing method.");
    }
    if (!bitmap || !bitmap.width || !bitmap.height) {
      throw new Error("The selected image has invalid dimensions.");
    }

    reportProgress(id, "resizing", 0.12);
    const resizeStartedAt = performance.now();
    const resizeScale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * resizeScale));
    const height = Math.max(1, Math.round(bitmap.height * resizeScale));
    resizedCanvas = new OffscreenCanvas(width, height);
    const resizedContext = resizedCanvas.getContext("2d");
    if (!resizedContext) throw new Error("The image worker could not resize this image.");
    resizedContext.drawImage(bitmap, 0, 0, width, height);
    const resizeMs = performance.now() - resizeStartedAt;
    const resizedBlob = await canvasBlob(resizedCanvas);

    reportProgress(id, "extracting", 0.18);
    const regionStartedAt = performance.now();
    cardCanvas = makeCardCanvas(resizedCanvas, width, height);
    const cardBlob = await canvasBlob(cardCanvas);
    const nameSourceBlob = await makeRegionBlob(cardCanvas, {
      x: 0.035, y: 0.025, width: 0.93, height: 0.135
    }, "original");
    const codeSourceBlob = await makeRegionBlob(cardCanvas, {
      x: 0.025, y: 0.84, width: 0.95, height: 0.15
    }, "original");
    const regionExtractionMs = performance.now() - regionStartedAt;

    reportProgress(id, "processing", 0.24);
    const preprocessingStartedAt = performance.now();
    const [processedBlob, nameBlob, codeBlob] = await Promise.all([
      makeProcessedBlob(cardCanvas, mode),
      makeRegionBlob(cardCanvas, {
        x: 0.035, y: 0.025, width: 0.93, height: 0.135
      }, mode),
      makeRegionBlob(cardCanvas, {
        x: 0.025, y: 0.84, width: 0.95, height: 0.15
      }, mode)
    ]);

    self.postMessage({
      id,
      type: "result",
      result: {
        resizedBlob,
        cardBlob,
        processedBlob,
        nameSourceBlob,
        nameBlob,
        codeSourceBlob,
        codeBlob,
        dimensions: {
          originalWidth: bitmap.width,
          originalHeight: bitmap.height,
          resizedWidth: width,
          resizedHeight: height,
          cardWidth: cardCanvas.width,
          cardHeight: cardCanvas.height
        },
        timings: {
          resizeMs,
          regionExtractionMs,
          preprocessingMs: performance.now() - preprocessingStartedAt,
          workerTotalMs: performance.now() - startedAt
        },
        detected: false
      }
    });
  } finally {
    bitmap?.close?.();
    if (resizedCanvas) {
      resizedCanvas.width = 1;
      resizedCanvas.height = 1;
    }
    if (cardCanvas) {
      cardCanvas.width = 1;
      cardCanvas.height = 1;
    }
    resizedCanvas = null;
    cardCanvas = null;
  }
}

self.onmessage = event => {
  const { id, bitmap, mode } = event.data || {};
  if (event.data?.type !== "process") return;
  processImage(id, bitmap, mode).catch(error => {
    self.postMessage({
      id,
      type: "error",
      error: error?.message || "Image processing failed."
    });
  });
};
