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
export const ENV_ACTIONS = ['probe', 'transports', 'verify_pointer']

export function createEnvTool(actions) {
  return defineFamilyTool({
    name: ENV_TOOL_NAME,
    actions: ENV_ACTIONS,
    extraProperties: {
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
