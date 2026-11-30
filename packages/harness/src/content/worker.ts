import { PDFiumLibrary } from "@hyzyla/pdfium/inline"
import { PNG } from "pngjs"
import { ConversionError, readWorkerRequest, verifyWorkerLimits, type PdfConversionMode } from "./conversion.ts"

interface Request {
  readonly pdf: string
  readonly mode: PdfConversionMode
  readonly window: { readonly offset: number; readonly limit: number }
  readonly geometry?: { readonly dpi: number; readonly maxLongEdge: number; readonly maxPixelsPerPage: number }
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

/** Converts or slices one bounded PDF page window after proving the worker's OS limits. */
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
  const request = JSON.parse(await readWorkerRequest()) as Request
  if (request.mode !== "images" && request.mode !== "pdf") {
    throw new ConversionError("invalid", "invalid PDF conversion mode")
  }
  if (!Number.isInteger(request.window.offset) || request.window.offset < 1 || !Number.isInteger(request.window.limit) || request.window.limit < 1) {
    throw new ConversionError("invalid", "invalid PDF page window")
  }
  if (request.mode === "images") {
    const geometry = request.geometry
    if (
      geometry === undefined ||
      !Number.isInteger(geometry.dpi) ||
      !finitePositive(geometry.dpi) ||
      !finitePositive(geometry.maxLongEdge) ||
      !finitePositive(geometry.maxPixelsPerPage)
    ) {
      throw new ConversionError("invalid", "invalid PDF geometry limits")
    }
  }
  const bytes = Buffer.from(request.pdf, "base64")
  const library = await PDFiumLibrary.init({ disableBase64Warning: true })
  try {
    const document = await library.loadDocument(bytes)
    try {
      const total = document.getPageCount()
      if (total < 1) throw new ConversionError("invalid", "PDF has no pages")
      if (request.window.offset > total) {
        throw new ConversionError("invalid", `pageOffset ${request.window.offset} is past the PDF's ${total} pages`)
      }
      const firstPage = request.window.offset
      const lastPage = Math.min(total, request.window.offset + request.window.limit - 1)
      if (request.mode === "pdf") {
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
      const geometry = request.geometry!
      const pages: Array<{ page: number; total: number; png: string; width: number; height: number }> = []
      for (let number = firstPage; number <= lastPage; number += 1) {
        const page = document.getPage(number - 1)
        try {
          const original = page.getOriginalSize()
          if (!finitePositive(original.originalWidth) || !finitePositive(original.originalHeight)) {
            throw new ConversionError("invalid", `PDF page ${number} has invalid geometry`)
          }
          const pixelScale = Math.sqrt(geometry.maxPixelsPerPage / (original.originalWidth * original.originalHeight))
          const scale = Math.min(
            geometry.dpi / 72,
            geometry.maxLongEdge / original.originalWidth,
            geometry.maxLongEdge / original.originalHeight,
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
          pages.push({ page: number, total, png: Buffer.from(image.data).toString("base64"), width: image.width, height: image.height })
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
