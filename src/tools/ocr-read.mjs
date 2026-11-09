/**
 * `computer_ocr_read` — the recogniser, pointed at a file instead of at the screen.
 *
 * `computer_locate` answers "what does the screen say, and where"; this answers "what does this
 * image say", for pictures that are already on disk. The distinction is not cosmetic: a capture has
 * a known origin and its coordinates can be clicked, while a file does not, so this tool reports
 * image pixels and never screen coordinates.
 *
 * @module computer-use/tools/ocr-read
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const OCR_READ_TOOL_NAME = 'computer_ocr_read'

/** Every action this family exposes, in dispatch order. */
export const OCR_READ_ACTIONS = ['read']

export function createOcrReadTool(actions) {
  return defineFamilyTool({
    name: OCR_READ_TOOL_NAME,
    actions: OCR_READ_ACTIONS,
    extraProperties: {
      image: {
        type: 'string',
        description:
          'read: the image file to read, resolved against "cwd" — a saved screenshot, a crop, any PNG, JPEG, BMP or GIF on disk.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description:
          'read: read only this rectangle of the image, in its own pixels, as "x,y,width,height" or {x,y,width,height}. PNG input only: the crop is made by this plugin\'s codec, and the coordinates that come back stay in the original image\'s space.',
      },
      language: {
        type: 'string',
        description: 'read: recogniser language. Defaults to the configured one (zh-Hans-CN).',
      },
      engine: {
        type: 'string',
        enum: ['auto', 'local', 'winrt'],
        description:
          'read: which recogniser may answer. "auto" (default) prefers the shared offline engine, falling back to Windows\' own and naming that in "fault"; "local" requires the shared engine; "winrt" uses Windows\' only.',
      },
      minScore: {
        type: 'number',
        description:
          'read: confidence below which a line is dropped (the shared engine only; Windows reports no confidence). Default 0, which keeps every line.',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
