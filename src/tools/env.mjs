/**
 * `computer_env` — facts about this machine as an automation target.
 *
 * The read-only half: how big the screen is, where the pointer is, which window is in front, which
 * input paths exist, and where the helper scripts live. The one action that touches the pointer says
 * so in its name, and it is the only action in the plugin whose purpose is to disturb the desktop —
 * which is exactly why it is not folded into `probe`, where it used to run as a side effect of
 * asking a question.
 *
 * @module computer-use/tools/env
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const ENV_TOOL_NAME = 'computer_env'

/** Every action this family exposes, in dispatch order. */
export const ENV_ACTIONS = ['probe', 'transports', 'build', 'verify_pointer', 'dpi', 'calibrate']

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
          'calibrate: probe inside this pointer-space rectangle instead of the whole desktop, as "x,y,width,height" or {x,y,width,height}. Use it to keep the pointer inside one window.',
      },
      capture: {
        type: 'string',
        enum: ['screen', 'window'],
        description:
          'calibrate: what to measure. "screen" (default) measures the whole screen against the pointer space; "window" measures one window\'s captured bitmap against the screen, which is where a window capture\'s origin is decided — it needs "handle".',
      },
      handle: {
        type: 'string',
        description: 'calibrate capture:"window": the window whose captured bitmap should be measured.',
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
