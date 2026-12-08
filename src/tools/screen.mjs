/**
 * `computer_screen` — looking at the screen without touching it.
 *
 * The observation half of the loop the caller runs: look, decide, act, look again. Captures write a
 * real PNG, so the answer can be read as a picture; the pointer and the display metrics are one
 * spawn each and inject nothing.
 *
 * @module computer-use/tools/screen
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'
import { APPEARANCE_KINDS } from '../core/vision.mjs'

export const SCREEN_TOOL_NAME = 'computer_screen'

/** Every action this family exposes, in dispatch order. */
export const SCREEN_ACTIONS = ['screenshot', 'cursor', 'size', 'structure']

export function createScreenTool(actions) {
  return defineFamilyTool({
    name: SCREEN_TOOL_NAME,
    actions: SCREEN_ACTIONS,
    extraProperties: {
      path: {
        type: 'string',
        description:
          'screenshot: where to write the PNG. Defaults to a unique file under the configured screenshot directory, so nothing is overwritten.',
      },
      handle: {
        type: 'string',
        description:
          'screenshot: capture this window instead of the screen. Mutually exclusive with "region". Screenshots of a window use its own frame, not how it looks on the desktop. A window whose PrintWindow answer is effectively one colour (Chromium does this) is re-taken from the desktop rectangle and reports regionFallback: true.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description:
          'screenshot: capture only this screen rectangle, as "x,y,width,height" or {x,y,width,height}. Mutually exclusive with "handle".',
      },
      regionFallback: {
        type: 'boolean',
        description:
          'screenshot with "handle": whether a flat window capture may be re-taken from the desktop rectangle. Default true. Pass false to keep the window\'s own (flat) frame.',
      },
      source: {
        type: 'string',
        enum: ['auto', 'window', 'screen'],
        description:
          'screenshot with "handle": which picture to take. "auto" (default) asks the window to render itself and repairs a flat answer from the screen. "window" takes the window\'s own paint only. "screen" takes the window rectangle off the screen, which is the only one of the two that shows transient overlays and highlights layered on top — and it reports an "occlusion" finding when something else now covers that rectangle.',
      },
      cwd: CWD_PROPERTY,
      text: {
        type: 'boolean',
        description:
          'structure: read the text on the picture with the shared OCR engine. Default true; false skips the OCR pass and reports regions and detections only.',
      },
      regions: {
        type: 'boolean',
        description:
          'structure: segment the picture into flat rectangles. Default true; false reports text and detections only, which is faster.',
      },
      detect: {
        type: 'boolean',
        description:
          'structure: run the shared YOLOv8n detector when a model and the ONNX runtime are installed. Default true; it has no effect when they are not, and the reason is reported in notes.',
      },
      minScore: {
        type: 'number',
        description: 'structure: detector confidence floor, 0..1. Default 0.3.',
      },
      templates: {
        type: 'array',
        items: {
          type: ['string', 'object'],
          additionalProperties: true,
        },
        description:
          'structure: pictures to find in the capture, as file paths or {path, name, minScore, scale, maxMatches}. Each match comes back as an element of kind "image" with its box, center and pointer coordinates. Use it to locate an icon or a button that has no text to match.',
      },
      needles: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'structure: keep only the text lines containing one of these, so OCR answers a question instead of listing the screen. Everything read still feeds nearbyText.',
      },
      objects: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'structure: keep only the detector boxes of these COCO classes, for example "person". Without it every class the model finds is returned.',
      },
      appearance: {
        type: ['string', 'array'],
        items: { type: 'string', enum: [...APPEARANCE_KINDS] },
        description:
          'structure: keep only the segmented rectangles of these appearance classes. "text" means full of glyph-like edges, not that it carries a string.',
      },
      maxElements: {
        type: 'number',
        description: 'structure: cap on the returned element list. Default 400.',
      },
      verified: {
        type: 'boolean',
        description:
          'structure: use the coordinate space measured by computer_env {action:"calibrate"} when one has been measured this process. Default true; false forces the arithmetic mapping.',
      },
    },
    handlers: actions,
  })
}
