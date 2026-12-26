import { DEFAULT_UPLOAD_LIMITS } from "../../content/attachments.ts"
import type { ImageGenModels } from "../../inputs/shapes.ts"

/** Maximum allowed image payload size (aligned with default attachment `maxImageBytes`: 20 MiB). */
export const MAX_IMAGE_BYTES = DEFAULT_UPLOAD_LIMITS.maxImageBytes

/** Default upstream timeout for image generation requests (2 minutes). */
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 120_000

export interface ImageGenInputImage {
  readonly mimeType: string
  readonly data: string
}

export interface ImageGenRequest {
  readonly prompt: string
  readonly transparentBackground?: boolean
  readonly size?: string
  readonly images?: ReadonlyArray<ImageGenInputImage>
  readonly model?: string
}

export interface ImageGenResponse {
  readonly model: string
  readonly bytes: Uint8Array
  readonly revisedPrompt?: string
}

export interface ImageGenClient {
  readonly model: string
  generate(request: ImageGenRequest, signal: AbortSignal): Promise<ImageGenResponse>
}

export class ImageGenError extends Error {
  constructor(
    readonly status: number | null,
    readonly tag: string | null,
    message: string,
  ) {
    super(message)
    this.name = "ImageGenError"
  }
}

export interface ResolvedImageGenConfig {
  readonly defaultModel: string
  readonly models: ImageGenModels
  readonly modelIds: ReadonlyArray<string>
}

/**
 * Resolves static multi-model `image_gen` configuration without stripping
 * provider prefixes so upstream model IDs (e.g. `xai/grok-imagine-image`) are preserved verbatim.
 */
export const resolveImageGenConfig = (input: {
  readonly model?: string | null
  readonly models?: ImageGenModels | null
}): ResolvedImageGenConfig => {
  const configuredModels = input.models ?? {}
  const modelIds = Object.keys(configuredModels)
  const rawModel = input.model === undefined || input.model === null ? null : input.model.trim()
  const normalizedModel = rawModel === "" ? null : rawModel

  if (modelIds.length > 0) {
    if (normalizedModel !== null) {
      if (!Object.hasOwn(configuredModels, normalizedModel)) {
        throw new ImageGenError(
          null,
          "invalid_model",
          `imageGenModel ${JSON.stringify(normalizedModel)} must be a key in imageGenModels (${modelIds.join(", ")})`,
        )
      }
      return { defaultModel: normalizedModel, models: configuredModels, modelIds }
    }
    return { defaultModel: modelIds[0]!, models: configuredModels, modelIds }
  }

  if (normalizedModel !== null) {
    return {
      defaultModel: normalizedModel,
      models: { [normalizedModel]: {} },
      modelIds: [normalizedModel],
    }
  }

  throw new ImageGenError(
    null,
    "invalid_model",
    "at least one image generation model must be configured via imageGenModel or imageGenModels",
  )
}

const normalizeBaseUrl = (baseUrl: string): string => baseUrl.trim().replace(/\/+$/, "")

const extractErrorTag = (body: unknown): string | null => {
  if (typeof body !== "object" || body === null) return null
  const error = (body as Record<string, unknown>).error
  if (typeof error === "object" && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === "string" && code.length > 0) return code
    const type = (error as Record<string, unknown>).type
    if (typeof type === "string" && type.length > 0) return type
    const message = (error as Record<string, unknown>).message
    if (typeof message === "string" && message.length > 0) return message
  }
  return null
}

export interface ImageGenClientOptions {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model?: string | null
  readonly models?: ImageGenModels | null
  readonly timeoutMs?: number
}

/**
 * Creates an OpenAI-compatible image generation client targeting `cliapiproxy`
 * (`POST /v1/images/generations` and `POST /v1/images/edits` JSON payloads).
 */
export const imageGenClient = (
  options: ImageGenClientOptions,
  fetchFn: typeof fetch = fetch,
): ImageGenClient => {
  const baseUrl = normalizeBaseUrl(options.baseUrl)
  const resolved = resolveImageGenConfig({
    model: options.model ?? null,
    models: options.models ?? null,
  })
  const allowedModels = new Set(resolved.modelIds)
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS

  return {
    model: resolved.defaultModel,
    async generate(request: ImageGenRequest, signal: AbortSignal): Promise<ImageGenResponse> {
      const requested = request.model === undefined ? null : request.model.trim()
      const model = requested === null || requested === "" ? resolved.defaultModel : requested
      if (!allowedModels.has(model)) {
        throw new ImageGenError(
          null,
          "invalid_model",
          `model ${JSON.stringify(model)} is not in the configured image generation models (${resolved.modelIds.join(", ")})`,
        )
      }
      const images = request.images ?? []
      const isEdit = images.length > 0
      const url = `${baseUrl}${isEdit ? "/images/edits" : "/images/generations"}`

      const payload: Record<string, unknown> = {
        model,
        prompt: request.prompt,
        size: request.size ?? "auto",
        quality: "auto",
        background: request.transparentBackground ? "transparent" : "opaque",
      }
      if (isEdit) {
        payload.images = images.map((img) => ({
          image_url: `data:${img.mimeType};base64,${img.data}`,
        }))
      }

      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any([signal, timeoutSignal])
      let response: Response
      try {
        response = await fetchFn(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: combined,
        })
      } catch (error) {
        if (signal.aborted) throw error
        throw new ImageGenError(
          null,
          timeoutSignal.aborted ? "timeout" : "network_error",
          timeoutSignal.aborted ? `image generation timed out after ${timeoutMs} ms` : String(error),
        )
      }

      let json: unknown
      try {
        json = await response.json()
      } catch {
        if (!response.ok) {
          throw new ImageGenError(response.status, null, `upstream returned HTTP ${response.status}`)
        }
        throw new ImageGenError(response.status, "invalid_json", "upstream returned invalid JSON")
      }

      if (!response.ok) {
        const tag = extractErrorTag(json)
        throw new ImageGenError(
          response.status,
          tag,
          `upstream HTTP ${response.status}${tag === null ? "" : ` (${tag})`}`,
        )
      }

      const data = typeof json === "object" && json !== null ? (json as Record<string, unknown>).data : undefined
      const first = Array.isArray(data) && data.length > 0 ? data[0] : undefined
      if (typeof first !== "object" || first === null) {
        throw new ImageGenError(response.status, "missing_image", "upstream response did not include data[0]")
      }
      const record = first as Record<string, unknown>
      if (typeof record.b64_json !== "string" || record.b64_json.length === 0) {
        throw new ImageGenError(response.status, "missing_b64_json", "upstream response did not include b64_json")
      }

      const bytes = new Uint8Array(Buffer.from(record.b64_json, "base64"))
      if (bytes.byteLength === 0) {
        throw new ImageGenError(response.status, "empty_image", "decoded image payload was empty")
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new ImageGenError(
          response.status,
          "image_too_large",
          `decoded image (${bytes.byteLength} bytes) exceeds the ${MAX_IMAGE_BYTES} byte limit`,
        )
      }

      const revisedPrompt = typeof record.revised_prompt === "string" ? record.revised_prompt : undefined
      return {
        model,
        bytes,
        ...(revisedPrompt === undefined ? {} : { revisedPrompt }),
      }
    },
  }
}
