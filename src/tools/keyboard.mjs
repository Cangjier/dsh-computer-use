/**
 * `computer_keyboard` — typing real text and pressing real keys.
 *
 * Keystrokes go to the focused control, which is why both actions accept a window handle: with one,
 * the window is raised and verified first, so a key cannot land in the wrong application. That guard
 * is the difference between "type the search box" and "type into whatever the user was doing".
 *
 * @module computer-use/tools/keyboard
 */
import { CWD_PROPERTY, TRANSPORT_PROPERTY, defineFamilyTool } from './shared.mjs'

export const KEYBOARD_TOOL_NAME = 'computer_keyboard'

/** Every action this family exposes, in dispatch order. */
export const KEYBOARD_ACTIONS = ['type', 'key']

export function createKeyboardTool(actions) {
  return defineFamilyTool({
    name: KEYBOARD_TOOL_NAME,
    actions: KEYBOARD_ACTIONS,
    extraProperties: {
      text: {
        type: 'string',
        description:
          'type: the text to type. Chinese only travels through SendInput — the device transports are ASCII-only and fail loudly on an unmapped character, so the action falls through to it.',
      },
      chord: {
        type: 'string',
        description:
          'key: one key name (ENTER, TAB, A) or one SendKeys chord (^a for Ctrl+A, %{F4} for Alt+F4, {ENTER}). One chord per call.',
      },
      handle: {
        type: 'string',
        description:
          'type / key: raise and verify this window before typing. Without it the input goes to whatever currently has focus, which may be the user\'s own work.',
      },
      transport: TRANSPORT_PROPERTY,
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
