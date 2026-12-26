import { isAbsolute, resolve } from "node:path"
import { Schema } from "effect"
import { builtinTool, type Tool } from "../../agent/tools.ts"
import type { ImageGenModels } from "../../inputs/shapes.ts"
import type { PermissionCheck } from "../../permissions/rules.ts"
import { readReferenceImage, saveGeneratedImage } from "./artifact.ts"
import { ImageGenError, type ImageGenClient, type ImageGenInputImage } from "./backend.ts"
import description from "./description.md" with { type: "text" }

const baseImageGenFields = {
  prompt: Schema.NonEmptyString.annotate({
    description: "Detailed description of the image to generate or edit.",
  }),
  transparent_background: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Whether to request a transparent background (default: false).",
    }),
  ),
  size: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: "Requested image size (default: \"auto\").",
    }),
  ),
  referenced_image_paths: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString)
      .check(Schema.isMinLength(1), Schema.isMaxLength(5))
      .annotate({
        description: "Up to 5 local PNG/JPEG/WebP image paths to use as references. Mutually exclusive with num_last_images_to_include.",
      }),
  ),
  num_last_images_to_include: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })).annotate({
      description: "Include the last 1..5 inline tool-result images from the session as references. Mutually exclusive with referenced_image_paths.",
    }),
  ),
}

const SingleModelImageGenArgs = Schema.Struct(baseImageGenFields)

const buildImageGenArgs = (modelIds: ReadonlyArray<string>, defaultModel: string) =>
  modelIds.length > 1
    ? Schema.Struct({
        ...baseImageGenFields,
        model: Schema.optionalKey(
          Schema.Literals(modelIds).annotate({
            description: `Model ID to use (default: ${JSON.stringify(defaultModel)}).`,
          }),
        ),
      })
    : SingleModelImageGenArgs

const buildImageGenDescription = (
  models: ImageGenModels | null | undefined,
  modelIds: ReadonlyArray<string>,
  defaultModel: string,
): string => {
  if (modelIds.length <= 1 || models === null || models === undefined) return description
  const lines = modelIds.map((id) => {
    const entry = models[id]
    const tag = id === defaultModel ? " (default)" : ""
    const detail = entry?.description !== undefined ? `: ${entry.description}` : ""
    return `- \`${id}\`${tag}${detail}`
  })
  return `${description.trimEnd()}\n\nAvailable models:\n${lines.join("\n")}`
}

export interface ImageGenToolOptions {
  readonly saveRoot?: string | null
  readonly defaultModel?: string
  readonly models?: ImageGenModels | null
}

interface ImageGenPlan {
  readonly resolvedPaths: ReadonlyArray<string>
}

/** Builds the concise `output_hint` text returned alongside the generated image. */
export const formatOutputHint = (input: {
  readonly path: string
  readonly mimeType: string
  readonly bytesLength: number
  readonly contentId: string
  readonly model: string
  readonly revisedPrompt?: string
  readonly imageInput: boolean
}): string => {
  const lines = [
    `Saved generated image to ${input.path} (${input.mimeType}, ${input.bytesLength} bytes, sha256:${input.contentId}, model: ${input.model}).`,
  ]
  if (input.revisedPrompt !== undefined && input.revisedPrompt.trim() !== "") {
    lines.push(`Revised prompt: ${input.revisedPrompt.trim()}`)
  }
  const embedPath = /[()\s]/.test(input.path) ? `<${input.path}>` : input.path
  lines.push(
    "To show this image to the user after inspecting it, embed it in your reply with:",
    `![generated image](${embedPath})`,
    "Omit the markdown image embed if this draft should not be shown to the user.",
  )
  if (!input.imageInput) {
    lines.push("Note: The active model does not accept inline image input; inspect the saved file externally if needed.")
  }
  return lines.join("\n")
}

/** Built-in `image_gen` tool backed by `cliapiproxy`'s OpenAI-compatible image endpoints. */
export const imageGenTool = (client: ImageGenClient, options: ImageGenToolOptions = {}): Tool => {
  const modelIds = options.models !== undefined && options.models !== null ? Object.keys(options.models) : []
  const isMultiModel = modelIds.length > 1
  const defaultModel = options.defaultModel ?? (modelIds.length > 0 ? modelIds[0]! : client.model)
  const argsSchema = buildImageGenArgs(modelIds, defaultModel)
  const runtimeDescription = buildImageGenDescription(options.models, modelIds, defaultModel)

  return builtinTool<typeof SingleModelImageGenArgs & Record<never, never>, ImageGenPlan>({
    name: "image_gen",
    permission: "image_gen",
    extraPermissions: ["read"],
    description: runtimeDescription,
    args: argsSchema as typeof SingleModelImageGenArgs,
    prepare: (args, run) => {
      if (args.referenced_image_paths !== undefined && args.num_last_images_to_include !== undefined) {
        return {
          outcome: "failed",
          content: "referenced_image_paths and num_last_images_to_include are mutually exclusive; specify only one.",
        }
      }
      const resolvedPaths = (args.referenced_image_paths ?? []).map((p) =>
        isAbsolute(p) ? resolve(p) : resolve(run.cwd, p),
      )
      const check: PermissionCheck = {
        permission: "image_gen",
        subjects: [args.prompt],
        patterns: [args.prompt],
      }
      const extraChecks: ReadonlyArray<PermissionCheck> | undefined =
        resolvedPaths.length > 0
          ? [{ permission: "read", subjects: resolvedPaths, patterns: resolvedPaths }]
          : undefined
      return {
        check,
        ...(extraChecks === undefined ? {} : { extraChecks }),
        plan: { resolvedPaths },
      }
    },
    run: async (args, run, plan) => {
      try {
        const images: Array<ImageGenInputImage> = []
        if (plan.resolvedPaths.length > 0) {
          for (const resolvedPath of plan.resolvedPaths) {
            const loaded = await readReferenceImage(resolvedPath, run.cwd)
            images.push({ mimeType: loaded.mimeType, data: loaded.data })
          }
        } else if (args.num_last_images_to_include !== undefined) {
          const recent = run.recentImages?.(args.num_last_images_to_include) ?? []
          if (recent.length === 0) {
            return {
              outcome: "failed",
              content: "No recent inline images are available in this session for num_last_images_to_include.",
            }
          }
          for (const img of recent) {
            images.push({ mimeType: img.mimeType, data: img.data })
          }
        }

        const generated = await client.generate(
          {
            prompt: args.prompt,
            transparentBackground: args.transparent_background ?? false,
            size: args.size ?? "auto",
            images,
            ...(isMultiModel
              ? { model: (args as { readonly model?: string }).model ?? defaultModel }
              : {}),
          },
          run.signal,
        )

        const saved = await saveGeneratedImage({
          bytes: generated.bytes,
          saveRoot: options.saveRoot ?? null,
          cwd: run.cwd,
          sessionId: run.sessionId,
          callId: run.toolCallId,
        })

        const outputHint = formatOutputHint({
          path: saved.path,
          mimeType: saved.mimeType,
          bytesLength: saved.bytesLength,
          contentId: saved.contentId,
          model: generated.model,
          ...(generated.revisedPrompt === undefined ? {} : { revisedPrompt: generated.revisedPrompt }),
          imageInput: run.imageInput,
        })

        if (!run.imageInput) {
          return {
            outcome: "success",
            content: outputHint,
          }
        }

        return {
          outcome: "success",
          content: [
            { type: "text", text: outputHint },
            {
              type: "image",
              path: saved.path,
              mimeType: saved.mimeType,
              data: Buffer.from(generated.bytes).toString("base64"),
              representation: {
                representationId: `image:${saved.contentId}`,
                contentId: saved.contentId,
                mediaType: saved.mimeType,
                digest: saved.contentId,
                transformation: "image-original",
              },
              metadata: {
                path: saved.path,
                source: "image_gen",
                model: generated.model,
              },
            },
          ],
        }
      } catch (error) {
        if (run.signal.aborted) throw error
        if (error instanceof ImageGenError) {
          return { outcome: "failed", content: `image_gen failed: ${error.message}` }
        }
        return {
          outcome: "failed",
          content: `image_gen failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },
  })
}
