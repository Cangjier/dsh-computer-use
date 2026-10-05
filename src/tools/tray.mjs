/**
 * `computer_tray` — the notification area, driven the way a person drives it.
 *
 * A tray icon is not a control that can be looked up: it has no text, no window of its own, and on
 * this machine the flyout that holds the hidden ones has no discoverable children at all. So this tool
 * is a search rather than a lookup — look at the pixels, hover what is drawn there, read the tooltip,
 * and when there is no tooltip, open the menu and let its items say what the icon is.
 *
 * @module computer-use/tools/tray
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const TRAY_TOOL_NAME = 'computer_tray'

/** Every action this family exposes, in dispatch order. */
export const TRAY_ACTIONS = ['area', 'icons', 'menu', 'invoke', 'dismiss']

export function createTrayTool(actions) {
  return defineFamilyTool({
    name: TRAY_TOOL_NAME,
    actions: TRAY_ACTIONS,
    extraProperties: {
      name: {
        type: 'string',
        description: 'icons / menu / invoke: the icon to act on, matched against its tooltip and its menu text.',
      },
      item: {
        type: 'string',
        description: 'invoke: the menu item to choose.',
      },
      confirm: {
        type: 'boolean',
        description:
          'invoke: answer the confirmation dialog the application opens after the item is chosen, if it opens one. Default true.',
      },
      match: {
        type: 'string',
        enum: ['contains', 'exact'],
        description: 'invoke: contains (default) or exact item-text matching.',
      },
      scope: {
        type: 'string',
        enum: ['auto', 'visible', 'overflow', 'both'],
        description: 'icons: which part of the tray to search — the bar, the hidden icons, or both.',
      },
      reveal: {
        type: 'boolean',
        description: 'icons / invoke: allow unfolding the hidden icons with a real click. Default true.',
      },
      names: {
        type: 'string',
        enum: ['auto', 'tooltip', 'menu'],
        description: 'icons: name icons by tooltip, by menu, or auto (tooltip first, then the menu).',
      },
      hover: {
        type: 'boolean',
        description: 'icons: hover each candidate to read its tooltip. Default true.',
      },
      maxHovers: {
        type: 'number',
        description: 'icons: stop after this many hovers. Default 16.',
      },
      maxMenus: {
        type: 'number',
        description: 'icons: stop after this many menus have been read, across both scopes. Default 8.',
      },
      x: {
        type: 'number',
        description: 'menu / invoke: the icon\'s screen x, as an alternative to naming it.',
      },
      y: {
        type: 'number',
        description: 'menu / invoke: the icon\'s screen y, as an alternative to naming it.',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
