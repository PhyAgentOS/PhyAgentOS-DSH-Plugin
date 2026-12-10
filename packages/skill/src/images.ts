import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractImages } from '@x-era/forge-core'

/** Output of a tool whose result may carry images: the data as text, then one block per image. */
export const imageOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args: unknown, value: unknown): ContentBlock[] => {
    const { images = [], ...result } = value as { images?: ImageAttachmentRef[] }
    return [
      { type: 'text', text: JSON.stringify(result, null, 2) },
      ...images.map(attachment => ({ type: 'image' as const, attachment })),
    ]
  },
}

/**
 * Store the images of a tool result as DSH attachments and list them under `images`.
 * When DSH cannot take them, the rest of the result is still returned, with the
 * reason in `imageError`: the tool itself has already run.
 */
export async function storeImages(ctx: Context, result: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { value, images } = extractImages(result)
  if (images.length === 0) return value
  try {
    const store = ctx.get('attachments')
    if (store === undefined) throw new Error('no attachment store is available')
    const inputs = images.map(({ name, contentType, data }) => ({ name, mediaType: contentType as ImageMediaType, data }))
    return { ...value, images: await store.saveImages(inputs) }
  } catch (error) {
    return { ...value, imageError: (error as Error).message }
  }
}
