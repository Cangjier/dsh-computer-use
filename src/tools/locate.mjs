/**
 * `computer_locate` — pixels into words and coordinates.
 *
 * Reading text with its boxes is what turns "click the 开始演示 button" into a coordinate, and it is
 * also how a step is confirmed afterwards. The matching rules and the recogniser's limits matter
 * more here than anywhere else in the plugin, so they are documented per action rather than assumed.
 *
 * @module computer-use/tools/locate
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const LOCATE_TOOL_NAME = 'computer_locate'

/** Every action this family exposes, in dispatch order. */
export const LOCATE_ACTIONS = ['read', 'find', 'click_text']

/** How a match is decided. */
const MATCH_MODES = ['contains', 'exact']

export function createLocateTool(actions) {
  return defineFamilyTool({
    name: LOCATE_TOOL_NAME,
    actions: LOCATE_ACTIONS,
    extraProperties: {
      needle: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'find: the text to look for, or several strings at once. click_text: one string. Matching ignores case and the spaces a recogniser inserts between CJK glyphs.',
      },
      handle: {
        type: 'string',
        description:
          'read / find: capture only this window, and report line boxes in screen coordinates. click_text: the same, plus the window must be in front before the click is allowed.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description:
          'read / find: read only this screen rectangle, as "x,y,width,height" or {x,y,width,height}. Mutually exclusive with "handle". A small region read at a larger scale is how small text becomes readable.',
      },
      scale: {
        type: ['number', 'string'],
        description:
          'read / find / click_text: enlarge before recognising. "auto" (default) grows a small image toward a 1000px long side, at most 3x; a number is used as-is.',
      },
      exact: {
        type: 'boolean',
        description: 'find / click_text: require the whole line to equal the needle instead of containing it. Default false.',
      },
      language: {
        type: 'string',
        description: 'read / find / click_text: recogniser language. Defaults to the configured one (zh-Hans-CN).',
      },
      index: {
        type: 'number',
        description: 'click_text: which match to click when several lines match. Default 0, in reading order.',
      },
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle'],
        description: 'click_text: which button to click with. Default "left".',
      },
      path: {
        type: 'string',
        description:
          'read / find: where to write the capture this call takes. Defaults to a unique file under the configured screenshot directory.',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
