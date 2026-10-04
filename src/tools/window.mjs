/**
 * `computer_window` — finding, raising and measuring the window an action is meant for.
 *
 * Real input goes to whatever is in front, so this tool exists to make "in front" a fact rather
 * than an assumption, and to hold the arithmetic that turns a window's client coordinates into
 * screen coordinates. The content offset it computes is not a constant; the measurement is the
 * point.
 *
 * @module computer-use/tools/window
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const WINDOW_TOOL_NAME = 'computer_window'

/** Every action this family exposes, in dispatch order. */
export const WINDOW_ACTIONS = ['windows', 'find', 'foreground', 'focus', 'calibrate']

export function createWindowTool(actions) {
  return defineFamilyTool({
    name: WINDOW_TOOL_NAME,
    actions: WINDOW_ACTIONS,
    extraProperties: {
      handle: {
        type: 'string',
        description: 'focus / calibrate: the window handle, as listed by action "windows".',
      },
      title: {
        type: 'string',
        description: 'find: case-insensitive substring of the window title.',
      },
      pid: {
        type: 'number',
        description: 'find: match this process id instead of a title.',
      },
      minWidth: {
        type: 'number',
        description: 'find: ignore windows narrower than this many pixels.',
      },
      client: {
        type: 'object',
        additionalProperties: true,
        description: 'calibrate: the client coordinate inside the window\'s content area, as {x,y}.',
      },
      arrived: {
        type: 'object',
        additionalProperties: true,
        description:
          'calibrate: where the application reported that click arrived, in client coordinates. Give it and nothing is clicked: the offset is pure arithmetic.',
      },
      offset: {
        type: 'object',
        additionalProperties: true,
        description:
          'calibrate: the provisional content offset used to aim the measuring click, as {x,y}. Defaults to the value measured on this machine for a browser.',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
