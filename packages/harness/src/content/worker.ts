import { PDFiumLibrary } from "@hyzyla/pdfium/inline"
import { PNG } from "pngjs"
import {
  ConversionError,
  defaultImagePolicy,
  readWorkerRequest,
  verifyWorkerLimits,
  type ImagePolicy,
  type PdfConversionMode,
} from "./conversion.ts"

interface PdfRequest {
  readonly kind: "pdf"
  readonly pdf: string
  readonly mode: PdfConversionMode
  readonly window: { readonly offset: number; readonly limit: number }
  readonly geometry?: { readonly dpi: number; readonly maxLongEdge: number; readonly maxPixelsPerPage: number }
  readonly imagePolicy?: ImagePolicy
}

interface ImageRequest {
  readonly kind: "image"
  readonly image: string
  readonly policy: ImagePolicy
}

type WorkerRequest = PdfRequest | ImageRequest

interface BunImageMetadata {
  readonly width: number
  readonly height: number
  readonly format?: string
}

interface BunImageInstance {
  metadata(): Promise<BunImageMetadata>
  resize(width: number, height: number, options?: { readonly fit?: "inside" | "cover" | "contain" | "fill" }): BunImageInstance
  png(): BunImageInstance
  webp(options?: { readonly quality?: number }): BunImageInstance
  jpeg(options?: { readonly quality?: number }): BunImageInstance
  bytes(): Promise<Uint8Array>
}

interface BunImageConstructor {
  new (input: Uint8Array): BunImageInstance
}

interface PdfiumWasmModule {
  readonly _FPDF_CreateNewDocument: () => number
  readonly _FPDF_ImportPagesByIndex: (
    destDoc: number,
    srcDoc: number,
    pageIndicesPtr: number,
    length: number,
    index: number,
  ) => number
  readonly _FPDF_SaveAsCopy: (destDoc: number, fileWritePtr: number, flags: number) => number
  readonly _FPDF_CloseDocument: (doc: number) => void
  readonly addFunction: (fn: (self: number, dataPtr: number, size: number) => number, signature: string) => number
  readonly removeFunction: (fnPtr: number) => void
  readonly wasmExports: {
    readonly malloc: (size: number) => number
    readonly free: (ptr: number) => void
  }
  readonly HEAPU8: Uint8Array
  readonly HEAP32: Int32Array
}

const finitePositive = (value: number) => Number.isFinite(value) && value > 0

const PROVIDER_IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
}

const LOSSLESS_PNG_FAST_CEILING = 512 * 1024
const WEBP_QUALITY_STEPS = [82, 68, 52, 38] as const
const FALLBACK_SCALE_STEPS = [0.75, 0.56, 0.42, 0.3] as const
const FALLBACK_WEBP_QUALITIES = [70, 50, 35] as const
const MIN_FALLBACK_LONG_EDGE = 256

const bunImageCtor = (): BunImageConstructor => {
  const ctor = (Bun as unknown as { readonly Image?: BunImageConstructor }).Image
  if (typeof ctor !== "function") {
    throw new ConversionError("unsupported", "Bun.Image is unavailable in this runtime")
  }
  return ctor
}

const fitDimensions = (width: number, height: number, maxLongEdge: number, maxPixels: number) => {
  const scale = Math.min(
    1,
    maxLongEdge / width,
    maxLongEdge / height,
    Math.sqrt(maxPixels / (width * height)),
  )
  if (!finitePositive(scale)) {
    throw new ConversionError("invalid", "image cannot fit its configured geometry limits")
  }
  if (scale >= 1) return { width, height, scaled: false }
  let outWidth = Math.max(1, Math.min(maxLongEdge, Math.floor(width * scale)))
  let outHeight = Math.max(1, Math.min(maxLongEdge, Math.floor(height * scale)))
  if (outWidth * outHeight > maxPixels) {
    if (outWidth >= outHeight) outWidth = Math.max(1, Math.floor(maxPixels / outHeight))
    else outHeight = Math.max(1, Math.floor(maxPixels / outWidth))
  }
  return {
    width: outWidth,
    height: outHeight,
    scaled: true,
  }
}

const assertEncodedDimensions = (outMeta: BunImageMetadata, policy: ImagePolicy) => {
  if (
    !Number.isInteger(outMeta.width) ||
    !Number.isInteger(outMeta.height) ||
    outMeta.width < 1 ||
    outMeta.height < 1 ||
    outMeta.width > policy.maxLongEdge ||
    outMeta.height > policy.maxLongEdge ||
    outMeta.width * outMeta.height > policy.maxPixels
  ) {
    throw new ConversionError("invalid", "encoded image exceeded configured geometry limits")
  }
}

const validatePolicy = (policy: ImagePolicy | undefined): ImagePolicy => {
  if (
    policy === undefined ||
    !Number.isInteger(policy.maxLongEdge) ||
    policy.maxLongEdge < 1 ||
    !Number.isInteger(policy.maxPixels) ||
    policy.maxPixels < 1 ||
    !Number.isInteger(policy.maxBytes) ||
    policy.maxBytes < 1
  ) {
    throw new ConversionError("invalid", "invalid image optimization policy")
  }
  return policy
}

const encodeBoundedImageBytes = async (
  bytes: Uint8Array,
  meta: BunImageMetadata,
  format: string,
  policy: ImagePolicy,
  ImageCtor: BunImageConstructor,
): Promise<{
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly width: number
  readonly height: number
  readonly quality: number | null
}> => {
  const fitted = fitDimensions(meta.width, meta.height, policy.maxLongEdge, policy.maxPixels)
  const renderAt = (width: number, height: number, scaled: boolean) => {
    const image = new ImageCtor(bytes)
    return scaled ? image.resize(width, height, { fit: "inside" }) : image
  }

  if (format === "png") {
    const pngBytes = fitted.scaled ? await renderAt(fitted.width, fitted.height, true).png().bytes() : bytes
    if (pngBytes.byteLength <= Math.min(policy.maxBytes, LOSSLESS_PNG_FAST_CEILING)) {
      const outMeta = fitted.scaled ? await new ImageCtor(pngBytes).metadata() : meta
      assertEncodedDimensions(outMeta, policy)
      return { bytes: pngBytes, mediaType: "image/png", width: outMeta.width, height: outMeta.height, quality: null }
    }
  }

  for (const quality of WEBP_QUALITY_STEPS) {
    const encoded = await renderAt(fitted.width, fitted.height, fitted.scaled).webp({ quality }).bytes()
    if (encoded.byteLength <= policy.maxBytes) {
      const outMeta = await new ImageCtor(encoded).metadata()
      assertEncodedDimensions(outMeta, policy)
      return { bytes: encoded, mediaType: "image/webp", width: outMeta.width, height: outMeta.height, quality }
    }
  }

  const baseLongEdge = Math.max(fitted.width, fitted.height)
  let previousLongEdge = baseLongEdge
  for (const factor of FALLBACK_SCALE_STEPS) {
    const stepLongEdge = Math.max(Math.min(MIN_FALLBACK_LONG_EDGE, baseLongEdge), Math.floor(baseLongEdge * factor))
    if (stepLongEdge >= previousLongEdge) continue
    previousLongEdge = stepLongEdge
    const step = fitDimensions(meta.width, meta.height, stepLongEdge, policy.maxPixels)
    for (const quality of FALLBACK_WEBP_QUALITIES) {
      const encoded = await renderAt(step.width, step.height, step.scaled).webp({ quality }).bytes()
      if (encoded.byteLength <= policy.maxBytes) {
        const outMeta = await new ImageCtor(encoded).metadata()
        assertEncodedDimensions(outMeta, policy)
        return { bytes: encoded, mediaType: "image/webp", width: outMeta.width, height: outMeta.height, quality }
      }
    }
  }

  throw new ConversionError("invalid", `image could not be compressed within ${policy.maxBytes} bytes`)
}

const optimizeImageInWorker = async (request: ImageRequest) => {
  const policy = validatePolicy(request.policy)
  const bytes = new Uint8Array(Buffer.from(request.image, "base64"))
  const ImageCtor = bunImageCtor()
  let meta: BunImageMetadata
  try {
    meta = await new ImageCtor(bytes).metadata()
  } catch (error) {
    throw new ConversionError(
      "invalid",
      `could not decode image metadata: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!Number.isInteger(meta.width) || !Number.isInteger(meta.height) || meta.width < 1 || meta.height < 1) {
    throw new ConversionError("invalid", "image has invalid dimensions")
  }
  const format = (meta.format ?? "").toLowerCase()
  const canonicalType = PROVIDER_IMAGE_MEDIA_TYPES[format] ?? null
  const fitted = fitDimensions(meta.width, meta.height, policy.maxLongEdge, policy.maxPixels)
  if (!fitted.scaled && bytes.byteLength <= policy.maxBytes && canonicalType !== null) {
    process.stdout.write(JSON.stringify({
      unchanged: true,
      mediaType: canonicalType,
      width: meta.width,
      height: meta.height,
      originalWidth: meta.width,
      originalHeight: meta.height,
      quality: null,
    }))
    return
  }

  const encoded = await encodeBoundedImageBytes(bytes, meta, format, policy, ImageCtor)
  process.stdout.write(JSON.stringify({
    mediaType: encoded.mediaType,
    width: encoded.width,
    height: encoded.height,
    originalWidth: meta.width,
    originalHeight: meta.height,
    quality: encoded.quality,
    image: Buffer.from(encoded.bytes).toString("base64"),
  }))
}

const slicePdfPages = (document: unknown, firstPage: number, lastPage: number): Uint8Array => {
  const internal = document as { readonly module?: PdfiumWasmModule; readonly documentIdx?: number }
  const mod = internal.module
  const srcDoc = internal.documentIdx
  if (mod === undefined || typeof srcDoc !== "number") {
    throw new ConversionError("unsupported", "PDFium document handle is unavailable for page slicing")
  }
  const destDoc = mod._FPDF_CreateNewDocument()
  if (destDoc === 0) throw new ConversionError("failed", "PDFium could not create a destination document")
  const indices = new Int32Array(lastPage - firstPage + 1)
  for (let i = 0; i < indices.length; i += 1) indices[i] = firstPage - 1 + i
  let idxPtr = 0
  let fwPtr = 0
  let writeCb = 0
  try {
    idxPtr = mod.wasmExports.malloc(indices.byteLength)
    if (idxPtr === 0) throw new ConversionError("failed", "PDFium could not allocate page indices")
    mod.HEAP32.set(indices, idxPtr >> 2)
    if (mod._FPDF_ImportPagesByIndex(destDoc, srcDoc, idxPtr, indices.length, 0) === 0) {
      throw new ConversionError("failed", `PDFium could not import pages ${firstPage}-${lastPage}`)
    }
    const chunks: Array<Uint8Array> = []
    writeCb = mod.addFunction((_self, dataPtr, size) => {
      if (size > 0) chunks.push(mod.HEAPU8.slice(dataPtr, dataPtr + size))
      return 1
    }, "iiii")
    fwPtr = mod.wasmExports.malloc(8)
    if (fwPtr === 0) throw new ConversionError("failed", "PDFium could not allocate file writer")
    mod.HEAP32[fwPtr >> 2] = 1
    mod.HEAP32[(fwPtr + 4) >> 2] = writeCb
    if (mod._FPDF_SaveAsCopy(destDoc, fwPtr, 0) === 0) {
      throw new ConversionError("failed", `PDFium could not serialize pages ${firstPage}-${lastPage}`)
    }
    return new Uint8Array(Buffer.concat(chunks))
  } finally {
    if (fwPtr !== 0) mod.wasmExports.free(fwPtr)
    if (writeCb !== 0) mod.removeFunction(writeCb)
    if (idxPtr !== 0) mod.wasmExports.free(idxPtr)
    mod._FPDF_CloseDocument(destDoc)
  }
}

/** Converts one bounded PDF page window or optimizes one image after proving OS limits. */
export const runConversionWorker = async () => {
  const expected = process.argv[3]
  if (expected === undefined) throw new ConversionError("unsupported", "conversion worker received no expected limits")
  const limits = JSON.parse(expected) as { dataBytes?: unknown; stackBytes?: unknown; cpuSeconds?: unknown }
  if (
    typeof limits.dataBytes !== "number" ||
    typeof limits.stackBytes !== "number" ||
    typeof limits.cpuSeconds !== "number"
  ) {
    throw new ConversionError("invalid", "conversion worker expected limits are malformed")
  }
  await verifyWorkerLimits({
    dataBytes: limits.dataBytes,
    stackBytes: limits.stackBytes,
    cpuSeconds: limits.cpuSeconds,
  })
  const request = JSON.parse(await readWorkerRequest()) as Partial<WorkerRequest>
  if (request.kind === "image") {
    await optimizeImageInWorker(request as ImageRequest)
    return
  }
  if (request.kind !== "pdf") {
    throw new ConversionError("invalid", "conversion worker request kind must be pdf or image")
  }
  const pdfRequest = request as PdfRequest
  if (pdfRequest.mode !== "images" && pdfRequest.mode !== "pdf") {
    throw new ConversionError("invalid", "invalid PDF conversion mode")
  }
  if (!Number.isInteger(pdfRequest.window.offset) || pdfRequest.window.offset < 1 || !Number.isInteger(pdfRequest.window.limit) || pdfRequest.window.limit < 1) {
    throw new ConversionError("invalid", "invalid PDF page window")
  }
  let pagePolicy: ImagePolicy | undefined
  if (pdfRequest.mode === "images") {
    const geometry = pdfRequest.geometry
    if (
      geometry === undefined ||
      !Number.isInteger(geometry.dpi) ||
      !finitePositive(geometry.dpi) ||
      !finitePositive(geometry.maxLongEdge) ||
      !finitePositive(geometry.maxPixelsPerPage)
    ) {
      throw new ConversionError("invalid", "invalid PDF geometry limits")
    }
    pagePolicy = pdfRequest.imagePolicy !== undefined
      ? validatePolicy(pdfRequest.imagePolicy)
      : {
          maxLongEdge: geometry.maxLongEdge,
          maxPixels: geometry.maxPixelsPerPage,
          maxBytes: defaultImagePolicy().maxBytes,
        }
  }
  const bytes = Buffer.from(pdfRequest.pdf, "base64")
  const library = await PDFiumLibrary.init({ disableBase64Warning: true })
  try {
    const document = await library.loadDocument(bytes)
    try {
      const total = document.getPageCount()
      if (total < 1) throw new ConversionError("invalid", "PDF has no pages")
      if (pdfRequest.window.offset > total) {
        throw new ConversionError("invalid", `pageOffset ${pdfRequest.window.offset} is past the PDF's ${total} pages`)
      }
      const firstPage = pdfRequest.window.offset
      const lastPage = Math.min(total, pdfRequest.window.offset + pdfRequest.window.limit - 1)
      if (pdfRequest.mode === "pdf") {
        if (firstPage === 1 && lastPage === total) {
          process.stdout.write(JSON.stringify({ total, firstPage, lastPage, unchanged: true }))
          return
        }
        const sliced = slicePdfPages(document, firstPage, lastPage)
        process.stdout.write(JSON.stringify({
          total,
          firstPage,
          lastPage,
          pdf: Buffer.from(sliced).toString("base64"),
        }))
        return
      }
      const geometry = pdfRequest.geometry!
      const effectivePolicy = pagePolicy!
      const pages: Array<{ page: number; total: number; data: string; mediaType: string; width: number; height: number }> = []
      for (let number = firstPage; number <= lastPage; number += 1) {
        const page = document.getPage(number - 1)
        try {
          const original = page.getOriginalSize()
          if (!finitePositive(original.originalWidth) || !finitePositive(original.originalHeight)) {
            throw new ConversionError("invalid", `PDF page ${number} has invalid geometry`)
          }
          const effectiveMaxLongEdge = Math.min(geometry.maxLongEdge, effectivePolicy.maxLongEdge)
          const effectiveMaxPixels = Math.min(geometry.maxPixelsPerPage, effectivePolicy.maxPixels)
          const pixelScale = Math.sqrt(effectiveMaxPixels / (original.originalWidth * original.originalHeight))
          const scale = Math.min(
            geometry.dpi / 72,
            effectiveMaxLongEdge / original.originalWidth,
            effectiveMaxLongEdge / original.originalHeight,
            pixelScale,
          )
          if (!finitePositive(scale)) throw new ConversionError("invalid", `PDF page ${number} cannot fit its geometry limits`)
          const image = await page.render({
            scale,
            colorSpace: "RGBA",
            transparent: false,
            renderFormFields: false,
            render: async ({ data, width, height }) => {
              if (
                !Number.isInteger(width) ||
                !Number.isInteger(height) ||
                width < 1 ||
                height < 1 ||
                width > geometry.maxLongEdge ||
                height > geometry.maxLongEdge ||
                width * height > geometry.maxPixelsPerPage
              ) {
                throw new ConversionError("invalid", `PDF page ${number} exceeded its raster limits`)
              }
              return PNG.sync.write({ width, height, data: Buffer.from(data) })
            },
          })
          const pngBytes = new Uint8Array(image.data)
          const fitsCompactPng =
            pngBytes.byteLength <= Math.min(effectivePolicy.maxBytes, LOSSLESS_PNG_FAST_CEILING) &&
            image.width <= effectivePolicy.maxLongEdge &&
            image.height <= effectivePolicy.maxLongEdge &&
            image.width * image.height <= effectivePolicy.maxPixels
          if (fitsCompactPng) {
            pages.push({
              page: number,
              total,
              data: Buffer.from(pngBytes).toString("base64"),
              mediaType: "image/png",
              width: image.width,
              height: image.height,
            })
          } else {
            const encoded = await encodeBoundedImageBytes(
              pngBytes,
              { width: image.width, height: image.height, format: "png" },
              "png",
              effectivePolicy,
              bunImageCtor(),
            )
            pages.push({
              page: number,
              total,
              data: Buffer.from(encoded.bytes).toString("base64"),
              mediaType: encoded.mediaType,
              width: encoded.width,
              height: encoded.height,
            })
          }
        } finally {
          page.close()
        }
      }
      process.stdout.write(JSON.stringify({ total, firstPage, lastPage, pages }))
    } finally {
      document.destroy()
    }
  } finally {
    library.destroy()
  }
}
