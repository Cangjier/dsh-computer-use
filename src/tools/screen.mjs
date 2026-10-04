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

export const SCREEN_TOOL_NAME = 'computer_screen'

/** Every action this family exposes, in dispatch order. */
export const SCREEN_ACTIONS = ['screenshot', 'cursor', 'size']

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
          'screenshot: capture this window instead of the screen. Mutually exclusive with "region". Screenshots of a window use its own frame, not how it looks on the desktop.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description:
          'screenshot: capture only this screen rectangle, as "x,y,width,height" or {x,y,width,height}. Mutually exclusive with "handle".',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
