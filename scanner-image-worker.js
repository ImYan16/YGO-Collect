const MAX_IMAGE_SIDE = 1600;
const CARD_RATIO = 2.5 / 3.5;
const CARD_NAME_REGION = { x: 0.035, y: 0.02, width: 0.86, height: 0.125 };
const CARD_CODE_REGION = { x: 0.62, y: 0.72, width: 0.35, height: 0.11 };
const CARD_TEXT_REGION = { x: 0.055, y: 0.755, width: 0.89, height: 0.17 };
const MAX_TEXT_REGION_WIDTH = 1600;
const MAX_TEXT_REGION_HEIGHT = 1200;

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

function integralRect(integral, stride, x1, y1, x2, y2) {
  return integral[y2 * stride + x2] -
    integral[y1 * stride + x2] -
    integral[y2 * stride + x1] +
    integral[y1 * stride + x1];
}

function findCardBounds(source) {
  if (Math.abs(source.width / source.height - CARD_RATIO) < 0.015) return null;

  const scale = Math.min(1, 256 / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The image worker could not inspect card boundaries.");
    context.drawImage(source, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    const stride = width + 1;
    const verticalEdges = new Uint32Array(stride * (height + 1));
    const horizontalEdges = new Uint32Array(stride * (height + 1));
    const gray = new Uint8Array(width * height);

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4;
        gray[y * width + x] = Math.round(
          pixels[offset] * 0.299 +
          pixels[offset + 1] * 0.587 +
          pixels[offset + 2] * 0.114
        );
      }
    }

    for (let y = 0; y < height; y += 1) {
      let verticalRow = 0;
      let horizontalRow = 0;
      const integralRow = (y + 1) * stride;
      const previousRow = y * stride;
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        const xGradient = x > 0 && x < width - 1
          ? Math.abs(gray[index + 1] - gray[index - 1])
          : 0;
        const yGradient = y > 0 && y < height - 1
          ? Math.abs(gray[index + width] - gray[index - width])
          : 0;
        verticalRow += xGradient;
        horizontalRow += yGradient;
        verticalEdges[integralRow + x + 1] =
          verticalEdges[previousRow + x + 1] + verticalRow;
        horizontalEdges[integralRow + x + 1] =
          horizontalEdges[previousRow + x + 1] + horizontalRow;
      }
    }

    const inset = 2;
    const step = Math.max(2, Math.round(Math.min(width, height) / 80));
    const ratios = [0.62, 0.67, CARD_RATIO, 0.77, 0.82];
    const maxHeight = Math.min(height - 2 * inset, Math.floor((width - 2 * inset) / 0.62));
    const minHeight = Math.max(32, Math.round(maxHeight * 0.38));
    const centerX = width / 2;
    const centerY = height / 2;
    const diagonal = Math.hypot(width, height);
    let best = null;

    for (const ratio of ratios) {
      for (let boxHeight = maxHeight; boxHeight >= minHeight; boxHeight -= step) {
        const boxWidth = Math.round(boxHeight * ratio);
        if (boxWidth > width - 2 * inset) continue;

        for (let y = inset; y + boxHeight < height - inset; y += step) {
          for (let x = inset; x + boxWidth < width - inset; x += step) {
            const verticalTop = y + inset;
            const verticalBottom = y + boxHeight - inset;
            const horizontalLeft = x + inset;
            const horizontalRight = x + boxWidth - inset;
            const leftCount = (verticalBottom - verticalTop) * (inset * 2 + 1);
            const topCount = (horizontalRight - horizontalLeft) * (inset * 2 + 1);
            const left = integralRect(
              verticalEdges, stride, x - inset, verticalTop, x + inset + 1, verticalBottom
            ) / leftCount;
            const right = integralRect(
              verticalEdges, stride, x + boxWidth - inset, verticalTop,
              x + boxWidth + inset + 1, verticalBottom
            ) / leftCount;
            const top = integralRect(
              horizontalEdges, stride, horizontalLeft, y - inset,
              horizontalRight, y + inset + 1
            ) / topCount;
            const bottom = integralRect(
              horizontalEdges, stride, horizontalLeft, y + boxHeight - inset,
              horizontalRight, y + boxHeight + inset + 1
            ) / topCount;
            const average = (left + right + top + bottom) / 4;
            const weakest = Math.min(left, right, top, bottom);
            const areaWeight = Math.sqrt((boxWidth * boxHeight) / (width * height));
            const centerDistance = Math.hypot(
              x + boxWidth / 2 - centerX,
              y + boxHeight / 2 - centerY
            ) / diagonal;
            const score = (weakest * 0.65 + average * 0.35) *
              (0.75 + areaWeight * 0.25) *
              (1 - centerDistance * 0.12);
            if (!best || score > best.score) best = { x, y, width: boxWidth, height: boxHeight, score };
          }
        }
      }
    }

    if (!best || best.score < 16) return null;
    const scaleX = source.width / width;
    const scaleY = source.height / height;
    return {
      x: best.x * scaleX,
      y: best.y * scaleY,
      width: best.width * scaleX,
      height: best.height * scaleY,
      confidence: Math.min(1, best.score / 80)
    };
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

function makeCardCanvas(source, width, height, detectedBounds) {
  let cropX = detectedBounds
    ? Math.max(0, detectedBounds.x - detectedBounds.width * 0.015)
    : 0;
  let cropY = detectedBounds
    ? Math.max(0, detectedBounds.y - detectedBounds.height * 0.015)
    : 0;
  let cropWidth = detectedBounds
    ? Math.min(width - cropX, detectedBounds.width * 1.03)
    : width;
  let cropHeight = detectedBounds
    ? Math.min(height - cropY, detectedBounds.height * 1.03)
    : height;
  if (cropWidth / cropHeight > CARD_RATIO) {
    const adjustedWidth = cropHeight * CARD_RATIO;
    cropX += (cropWidth - adjustedWidth) / 2;
    cropWidth = adjustedWidth;
  } else {
    const adjustedHeight = cropWidth / CARD_RATIO;
    cropY += (cropHeight - adjustedHeight) / 2;
    cropHeight = adjustedHeight;
  }
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(cropWidth)),
    Math.max(1, Math.round(cropHeight))
  );
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("The image worker could not create a processing canvas.");
  context.drawImage(
    source,
    cropX,
    cropY,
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
  const x = Math.max(0, Math.round(cardCanvas.width * rect.x));
  const y = Math.max(0, Math.round(cardCanvas.height * rect.y));
  const sourceWidth = Math.max(1, Math.min(
    cardCanvas.width - x,
    Math.round(cardCanvas.width * rect.width)
  ));
  const sourceHeight = Math.max(1, Math.min(
    cardCanvas.height - y,
    Math.round(cardCanvas.height * rect.height)
  ));
  const scale = Math.min(
    4,
    MAX_TEXT_REGION_WIDTH / sourceWidth,
    MAX_TEXT_REGION_HEIGHT / sourceHeight
  );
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
    const detectedBounds = findCardBounds(resizedCanvas);
    cardCanvas = makeCardCanvas(resizedCanvas, width, height, detectedBounds);
    const cardBlob = await canvasBlob(cardCanvas);
    const nameSourceBlob = await makeRegionBlob(cardCanvas, CARD_NAME_REGION, "original");
    const codeSourceBlob = await makeRegionBlob(cardCanvas, CARD_CODE_REGION, "original");
    const textSourceBlob = await makeRegionBlob(cardCanvas, CARD_TEXT_REGION, "original");
    const regionExtractionMs = performance.now() - regionStartedAt;

    reportProgress(id, "processing", 0.24);
    const preprocessingStartedAt = performance.now();
    const [processedBlob, nameBlob, codeBlob, textBlob] = await Promise.all([
      makeProcessedBlob(cardCanvas, mode),
      makeRegionBlob(cardCanvas, CARD_NAME_REGION, mode),
      makeRegionBlob(cardCanvas, CARD_CODE_REGION, mode),
      makeRegionBlob(cardCanvas, CARD_TEXT_REGION, mode)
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
        textSourceBlob,
        textBlob,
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
        detected: Boolean(detectedBounds),
        detectionConfidence: detectedBounds?.confidence || 0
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
