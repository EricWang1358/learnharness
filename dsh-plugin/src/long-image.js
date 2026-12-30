// Browser-only raster work shared by the native composer and DSH plugin.
// Defaults mirror dsh-attachment-local. Admission caps apply to the source,
// while normalization budgets apply to each output. No provider selection.
export const LONG_IMAGE_MAX_PARTS = 20
export const LONG_IMAGE_LIMITS = Object.freeze({
  maxImagesPerMessage: LONG_IMAGE_MAX_PARTS,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImageBytes: 50 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 65_535,
})

/** @typedef {{maxParts?: number, maxPixels?: number, maxDimension?: number, maxBytes?: number, signal?: AbortSignal}} SplitOptions */

/**
 * A narrow screenshot may exceed the long-edge cap even within the pixel
 * budget. Use both limits and keep a small overlap for text on a seam.
 * If fewer slots remain, scale entire panels instead of dropping the tail.
 * @param {number} width
 * @param {number} height
 * @param {SplitOptions} [options]
 */
export function planLongImage(width, height, options = {}) {
  const maxParts = Math.min(options.maxParts ?? LONG_IMAGE_MAX_PARTS, LONG_IMAGE_MAX_PARTS)
  const maxPixels = Math.min(options.maxPixels ?? 2048 ** 2, 2048 ** 2)
  const maxDimension = Math.min(options.maxDimension ?? 8192, 8192, maxPixels)
  if (![width, height, maxParts, maxPixels, maxDimension].every(n => Number.isSafeInteger(n) && n > 0)
    || height < 2 * width || maxParts < 2 || height > LONG_IMAGE_LIMITS.maxImageDimension
    || width * height > LONG_IMAGE_LIMITS.maxImagePixels) return []

  const side = Math.min(width, maxDimension, Math.floor(Math.sqrt(maxPixels)))
  const panel = Math.max(1, Math.floor(Math.min(maxDimension, maxPixels / side) * width / side))
  const overlap = Math.min(96, Math.round(width / 16), Math.floor(panel / 8))
  const count = Math.min(maxParts, height, Math.max(2, Math.ceil((height - overlap) / (panel - overlap))))
  const length = Math.ceil((height + (count - 1) * overlap) / count)
  const scale = Math.min(1, maxDimension / Math.max(width, length), Math.sqrt(maxPixels / (width * length)))
  const outputWidth = Math.max(1, Math.floor(width * scale))
  const outputHeight = Math.max(1, Math.floor(length * scale))
  return Array.from({ length: count }, (_, index) => ({
    y: Math.round(index * (height - length) / (count - 1)),
    width, height: length, outputWidth, outputHeight,
  }))
}

/** @param {HTMLCanvasElement} canvas @param {string} type @returns {Promise<Blob>} */
function encode(canvas, type) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.size && blob.type === type) resolve(blob)
    else reject(new Error('Image encoding failed'))
  }, type, 0.92))
}

/**
 * Allocate only one panel canvas at a time. Never mutate or return a partial
 * replacement for the original File, including on cancellation or failure.
 * @param {File} file
 * @param {SplitOptions} [options]
 * @returns {Promise<File[]>}
 */
export async function splitLongImage(file, options = {}) {
  const { signal } = options
  signal?.throwIfAborted()
  const maxBytes = Math.min(options.maxBytes ?? 4 * 1024 * 1024, 4 * 1024 * 1024)
  if (!file.size || file.size > LONG_IMAGE_LIMITS.maxImageBytes || !Number.isSafeInteger(maxBytes) || maxBytes < 1
    || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Unsupported screenshot')
  const source = await createImageBitmap(file)
  try {
    signal?.throwIfAborted()
    const panels = planLongImage(source.width, source.height, options)
    if (panels.length < 2) throw new Error('Cannot split this screenshot')
    const stem = file.name.replace(/\.[^.]*$/, '') || 'screenshot'
    const files = []
    const canvas = document.createElement('canvas')
    try {
      for (const panel of panels) {
        canvas.width = panel.outputWidth
        canvas.height = panel.outputHeight
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Canvas unavailable')
        context.imageSmoothingQuality = 'high'
        context.drawImage(source, 0, panel.y, panel.width, panel.height, 0, 0, canvas.width, canvas.height)
        let blob = await encode(canvas, 'image/png')
        signal?.throwIfAborted()
        if (blob.size > maxBytes) blob = await encode(canvas, 'image/webp')
        signal?.throwIfAborted()
        if (blob.size > maxBytes) throw new Error('Panel exceeds image byte limit')
        const name = `${stem}-${String(files.length + 1).padStart(2, '0')}.${blob.type.slice(6)}`
        files.push(new File([blob], name, { type: blob.type }))
      }
    } finally {
      canvas.width = canvas.height = 0
    }
    return files
  } finally {
    source.close()
  }
}
