declare module "*.sql" {
  const sql: string
  export default sql
}

declare module "pngjs" {
  export interface PngImage {
    readonly width: number
    readonly height: number
    readonly data: Uint8Array
  }

  export const PNG: {
    readonly sync: {
      readonly read: (buffer: Uint8Array) => PngImage
      readonly write: (image: PngImage) => Buffer
    }
  }
}
