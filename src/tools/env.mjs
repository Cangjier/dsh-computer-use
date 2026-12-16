/**
 * `computer_env` — facts about this machine as an automation target.
 *
 * Mostly read-only: how big the screen is, where the pointer is, which window is in front, which
 * input paths exist, and where the helper scripts live. Two actions disturb the desktop and both say
 * so in their name — `verify_pointer`, which moves the real pointer, and `verify_input`, which
 * injects one real click. That is why neither is folded into `probe`, where it would run as a side
 * effect of asking a question.
 *
 * @module computer-use/tools/env
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const ENV_TOOL_NAME = 'computer_env'

/** Every action this family exposes, in dispatch order. */
export const ENV_ACTIONS = [
  'probe',
  'transports',
  'build',
  'verify_pointer',
  'dpi',
  'calibrate',
  'desktop',
  'liveness',
  'click_guard',
  'point_tree',
  'clear_path',
  'verify_input',
]

export function createEnvTool(actions) {
  return defineFamilyTool({
    name: ENV_TOOL_NAME,
    actions: ENV_ACTIONS,
    extraProperties: {
      scope: {
        type: 'string',
        enum: ['client', 'driver'],
        description:
          'build: what to compile. "client" (default) is the user-mode program the device transports submit reports through, and needs no WDK; "driver" compiles the kernel driver package as well, which does need the WDK. Installing the driver is never done here.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description:
          'calibrate: probe inside this pointer-space rectangle instead of the whole desktop, as "x,y,width,height" or {x,y,width,height}. verify_input: the rectangle whose pixels are compared before and after the click — give it, or a handle. A region that does not contain the control that changes reports a change of zero.',
      },
      capture: {
        type: 'string',
        enum: ['screen', 'window'],
        description:
          'calibrate: what to measure. "screen" (default) measures the whole screen against the pointer space; "window" measures one window\'s captured bitmap against the screen, which is where a window capture\'s origin is decided — it needs "handle".',
      },
      handle: {
        type: 'string',
        description:
          'calibrate capture:"window": the window whose captured bitmap should be measured. click_guard: the window the click is meant for. verify_input: watch this whole window instead of a region.',
      },
      x: { type: 'number', description: 'click_guard / verify_input: screen x in pixels.' },
      y: { type: 'number', description: 'click_guard / verify_input: screen y in pixels.' },
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle'],
        description: 'verify_input: which button to inject. Default "left".',
      },
      gapMs: {
        type: 'number',
        description:
          'verify_input: milliseconds between the button press and the release, each sent as its own input call. Default 60. A control that hit-tests on the release needs the two separated in time; 0 sends them back to back.',
      },
      expected: {
        type: 'string',
        description: 'click_guard: the window handle the click is meant for, if it is given as "handle" instead.',
      },
      requireForeground: {
        type: 'boolean',
        description:
          'click_guard: require the expected window to hold the foreground. Default true, because input goes to the window that does, so a click sent while another is in front lands on that other one.',
      },
      waitSeconds: {
        type: 'number',
        description:
          'liveness: how long to wait between the two captures. Default 6, range 1..120. A taskbar clock repaints once a second, so anything from 2 up is enough to see it move.',
      },
      act: {
        type: 'boolean',
        description:
          'clear_path: actually minimize the shell overlay windows that cover the point, instead of only reporting them. Default false. Windows that are not known shell overlays are never touched either way.',
      },
      wide: {
        type: 'boolean',
        description: 'point_tree: also list every visible window whose rectangle covers the point, not just the one the hit test returned.',
      },
      keepScreenshots: {
        type: 'boolean',
        description:
          'calibrate: keep the two screenshots each probe takes, instead of deleting them, so the measurement can be looked at. Default false.',
      },
      verify: {
        type: 'boolean',
        description:
          'calibrate: take the final confirmation probe, which is the one the fit was not built from. Default true; false saves two captures at the cost of the only independent check.',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
