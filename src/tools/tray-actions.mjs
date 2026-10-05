/**
 * `computer_tray` actions.
 *
 * The core does the work — segment, hover, read, click, verify — and this layer decides what a caller
 * is allowed to ask for and how much of the evidence is worth returning. Two rules shape it:
 *
 * 1. **Every action that can be aimed at a thing must be given a way to name that thing.** `menu` and
 *    `invoke` take either `name` (which runs the search) or `x`/`y`; without one of them they refuse
 *    rather than act on a remembered coordinate.
 * 2. **The layout is returned with the icons, not instead of them**, because the coordinate space and
 *    the state of the flyout are what a caller needs to read the rest correctly.
 *
 * @module computer-use/tools/tray-actions
 */
import {
  TRAY_SCRATCH_DIR,
  dismissTray,
  findTrayIcon,
  invokeTrayMenuItem,
  openTrayMenu,
  readPointer,
  restorePointer,
  shellLayout,
  summariseMenu,
} from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

/** The part of a layout worth putting in a tool result. */
function layoutSummary(layout) {
  return {
    physical: layout.physical,
    awareness: layout.awareness,
    applied: layout.applied,
    screen: layout.screen,
    taskbar: layout.taskbar?.rect ?? null,
    notifyArea: layout.notifyArea?.rect ?? null,
    chevron: layout.chevron === null ? null : { rect: layout.chevron.rect, point: layout.chevron.point },
    pinned: layout.pinned?.rect ?? null,
    pager: layout.pager?.rect ?? null,
    overflow: layout.overflow === null ? null : { rect: layout.overflow.rect, open: layout.overflow.open },
    overflowOpen: layout.overflowOpen,
    win32Popup: layout.popup?.open === true,
    autoHide: layout.autoHide,
    warnings: layout.warnings,
  }
}

/** One icon, as the caller needs it. */
function iconSummary(icon) {
  return {
    id: icon.id,
    scope: icon.scope,
    name: icon.name,
    point: icon.point,
    box: icon.box,
    tipText: icon.tipText,
    menuItems: icon.menuItems ?? null,
    duplicateOf: icon.duplicateOf ?? null,
    namedBy: icon.name !== null ? 'tooltip' : (icon.menuItems ?? []).length > 0 || (icon.menuText ?? '') !== '' ? 'menu' : null,
  }
}

/** One region's inventory, without the parts that are only of interest when something is wrong. */
function inventorySummary(inventory) {
  return {
    scope: inventory.scope,
    region: inventory.region,
    shot: inventory.shot,
    blobs: inventory.blobs,
    backdrop: inventory.backdrop,
    candidates: inventory.candidates,
    icons: inventory.icons.map(iconSummary),
    hovers: inventory.hovers,
    menus: inventory.menus,
    notes: inventory.notes,
  }
}

/**
 * Build the `computer_tray` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createTrayActions(config, logger) {
  /** The reading settings and scratch directory every call here shares. */
  const reading = {
    scratchDir: config.tray?.scratchDir ?? TRAY_SCRATCH_DIR,
    language: config.ocr.language,
    scale: config.ocr.scale,
    timeoutMs: config.ocr.timeoutMs,
  }

  /** A point, when the caller gave one. */
  function givenPoint(args) {
    const x = Number(args.x)
    const y = Number(args.y)
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y }
    if (args.x !== undefined || args.y !== undefined) {
      throw new ComputerUseError('computer_tray: x 和 y 必须成对给出，且都是数字。')
    }
    return null
  }

  /**
   * Which icon an action is meant for: an explicit point, or a name run through the search.
   * @param {object} args - the tool arguments.
   * @param {string} action - the calling action, for error messages.
   * @returns {Promise<{point: object, layout: object, via: string, found?: object}>} the target.
   */
  async function resolveTarget(args, action) {
    const point = givenPoint(args)
    if (point !== null) {
      return { point, layout: await shellLayout(reading), via: 'point' }
    }
    const name = typeof args.name === 'string' && args.name.trim() !== '' ? args.name : null
    if (name === null) {
      throw new ComputerUseError(
        `computer_tray ${action}: 需要指定图标：给 name（图标名，会在 tooltip 与菜单文字里匹配）或 x/y（图标在屏幕上的点）。`,
      )
    }
    const found = await findTrayIcon({
      ...reading,
      name,
      scope: args.scope ?? 'auto',
      reveal: args.reveal !== false,
      hover: args.hover !== false,
      names: args.names ?? 'auto',
      maxHovers: Number.isFinite(Number(args.maxHovers)) ? Number(args.maxHovers) : undefined,
      maxMenus: Number.isFinite(Number(args.maxMenus)) ? Number(args.maxMenus) : undefined,
    })
    if (found.matches.length === 0) {
      const where = found.searched.map((inventory) => `${inventory.scope}(${inventory.candidates} 个候选)`).join('、')
      throw new ComputerUseError(
        `computer_tray ${action}: 托盘里没有名字匹配 ${JSON.stringify(name)} 的图标（搜过：${where || '没有可搜的区域'}）。`
          + '先用 action "icons" 不带 name 列出托盘里有什么——很多图标没有 tooltip，只能靠菜单文字认出来。',
      )
    }
    return { point: found.matches[0].point, layout: found.layout, via: 'name', found }
  }

  return {
    /**
     * Report the tray's geometry and state.
     * @returns {Promise<object>} the layout.
     */
    async area() {
      const layout = await shellLayout(reading)
      return {
        action: 'area',
        ...layoutSummary(layout),
        note: layout.overflowOpen
          ? '隐藏图标区是展开的：隐藏的图标现在就在屏幕上，可以直接点或找。'
          : '隐藏图标区没有展开：不在通知区域里的图标现在看不见；`icons` 会用一次真实点击把它展开。',
      }
    },

    /**
     * Inventory the tray's icons and name them.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the inventories, the matches, and the layout.
     */
    async icons(args) {
      const started = Date.now()
      const origin = await readPointer(reading)
      const found = await findTrayIcon({
        ...reading,
        name: typeof args.name === 'string' && args.name.trim() !== '' ? args.name : undefined,
        scope: args.scope ?? 'both',
        reveal: args.reveal !== false,
        hover: args.hover !== false,
        names: args.names ?? 'auto',
        maxHovers: Number.isFinite(Number(args.maxHovers)) ? Number(args.maxHovers) : undefined,
        maxMenus: Number.isFinite(Number(args.maxMenus)) ? Number(args.maxMenus) : undefined,
      })

      const restored = args.restorePointer === false ? null : await restorePointer(origin, reading)
      const notes = [...found.notes]
      if (found.revealed?.opened === true && found.layout.overflowOpen) {
        notes.push('隐藏图标区由这次调用展开，并且保持展开——后面要右键的图标现在够得着；要收起来用 action "dismiss"。')
      }
      const icons = found.searched.flatMap((inventory) => inventory.icons)
      const named = icons.filter((icon) => icon.name !== null || (icon.menuItems ?? []).length > 0 || (icon.menuText ?? '') !== '')
      if (icons.length === 0) {
        notes.push(
          '一个候选都没有：这个区域里没有找到成形的图标。可能托盘是空的，也可能任务栏被别的窗口盖住了——'
            + '本动作按像素判断，盖住就看不见。',
        )
      }
      logger.info(`computer-use: 托盘清点 ${icons.length} 个候选，识别出 ${named.length} 个（${Date.now() - started} ms）`)

      return {
        action: 'icons',
        found: found.matches.length > 0,
        matches: found.matches.map(iconSummary),
        icons: icons.map(iconSummary),
        searched: found.searched.map(inventorySummary),
        revealed:
          found.revealed === null
            ? null
            : {
                opened: found.revealed.opened === true,
                alreadyOpen: found.revealed.alreadyOpen === true,
                changed: found.revealed.changed === true,
                change: found.revealed.change?.box ?? null,
              },
        layout: layoutSummary(found.layout),
        pointerRestored: restored !== null,
        elapsedMs: Date.now() - started,
        notes,
      }
    },

    /**
     * Right-click an icon and read its menu.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the menu and its items.
     */
    async menu(args) {
      const target = await resolveTarget(args, 'menu')
      const menu = await openTrayMenu({ ...reading, point: target.point, layout: target.layout })
      return {
        action: 'menu',
        target: { point: target.point, via: target.via },
        opened: menu.opened,
        // The full items, each with its own text *and* the point that clicks it: reading a menu is
        // usually a step towards choosing from it, and a list of strings would send the caller back to
        // OCR to find out where the row is.
        items: menu.items,
        itemCount: menu.itemCount,
        box: menu.box,
        boxSource: menu.boxSource,
        change: menu.change,
        popup: menu.popup,
        shot: menu.shot,
        before: menu.before,
        after: menu.after,
        engine: menu.engine,
        reason: menu.reason ?? null,
        notes: [
          '菜单现在是开着的：它是那个应用自己的模态菜单，读完不会自己关。要选一项用 action "invoke"，要关掉用 action "dismiss" 或 computer_keyboard {action:"key", chord:"{ESC}"}。',
          ...menu.warnings,
        ],
      }
    },

    /**
     * Right-click an icon and choose a menu item.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} what was chosen, or why nothing was.
     */
    async invoke(args) {
      const item = typeof args.item === 'string' ? args.item.trim() : ''
      if (item === '') {
        throw new ComputerUseError(
          'computer_tray invoke: 需要 item（要选的菜单项文字）。不知道有哪些项时，先用 action "menu" 把它读出来再照抄。',
        )
      }
      const target = await resolveTarget(args, 'invoke')
      const outcome = await invokeTrayMenuItem({
        ...reading,
        point: target.point,
        layout: target.layout,
        item,
        match: args.match,
        confirm: args.confirm !== false,
      })
      logger.info(`computer-use: 托盘菜单项 ${JSON.stringify(item)} → clicked=${outcome.clicked} 确认框=${outcome.confirmation?.appeared === true ? (outcome.confirmation.clicked ? '已作答' : '未作答') : '没有'}`)
      return {
        action: 'invoke',
        target: { point: target.point, via: target.via },
        ...outcome,
        notes: [
          outcome.clicked === true
            ? '点击已发出，并且用「菜单那块像素有没有回到点开之前」验证过它关掉了。应用有没有照做是另一回事。'
            : '没有点击任何东西。',
          ...(outcome.confirmation?.appeared === true
            ? [
                outcome.confirmation.clicked === true
                  ? `应用紧接着问了一个问题（窗口「${outcome.confirmation.window?.title ?? '?'}」），已点中「${outcome.confirmation.button?.text ?? '?'}」${outcome.confirmation.verified === true ? '并确认它消失了' : '，但它在等待时间内没有消失'}。`
                  : `应用开了一个确认框，但没有点（${outcome.confirmation.reason ?? '原因不明'}）。`,
              ]
            : []),
          ...(outcome.menuClosed === false
            ? ['菜单在等待时间内没有回到点开之前的样子：可能命令很慢，也可能菜单还开着——用 action "dismiss" 收尾。']
            : []),
        ],
      }
    },

    /**
     * Dismiss a menu and fold the hidden icons away.
     * @returns {Promise<object>} what went away.
     */
    async dismiss() {
      const outcome = await dismissTray(reading)
      return { action: 'dismiss', ...outcome }
    },
  }
}
