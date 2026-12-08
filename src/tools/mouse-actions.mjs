/**
 * `computer_mouse` actions.
 *
 * `click` and `click_client` come straight from the core, guards included. `move`, `scroll` and
 * `scroll_to` are built here out of the same primitives, with the same arrival check `click` uses: a
 * transport that cannot position the pointer is skipped rather than trusted, because a device that
 * accepts a report and moves nothing is indistinguishable from success at the API level.
 *
 * `scroll_to` is the one action here that reads the screen as well as touching it, because a wheel
 * notification says nothing about how far the application scrolled. It watches one rectangle: capture,
 * search, compare with the frame before, step again — and a rectangle that stopped changing is the end
 * of the list, not a reason to keep scrolling.
 *
 * @module computer-use/tools/mouse-actions
 */
import { join, resolve } from 'node:path'
import {
  CONTENT_OFFSET,
  DRAG_REASONS,
  TRANSPORT_PREFERENCE,
  annotateMatches,
  click as coreClick,
  clickClient as coreClickClient,
  clientToScreen,
  cursor as coreCursor,
  desktop,
  difference,
  drag as coreDrag,
  findLines,
  matchTemplate,
  normaliseScales,
  parseRegion,
  readPngFile,
  recogniseImage,
  screenshot as capture,
  virtualMouseInput,
  windowByHandle,
  writePngFile,
} from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

/** Three pixels of slack: absolute positioning quantises the desktop onto 0..32767 and rounds. */
const ARRIVAL_TOLERANCE = 3

/** How many scroll steps `scroll_to` takes when the caller does not say. */
const DEFAULT_SCROLL_TO_STEPS = 12

/** The ceiling on `scroll_to` steps: each one is a capture plus a recognition, so it is not free. */
const MAX_SCROLL_TO_STEPS = 60

/** Changed pixels below which two consecutive frames of the watched rectangle count as one picture. */
const DEFAULT_NO_CHANGE_PIXELS = 16

/** The template-match floor `scroll_to` starts from, the same one the locate actions use. */
const DEFAULT_MIN_SCORE = 0.85

/** How long to let the application react before the "after" frame of a drag's evidence is taken. */
const DRAG_SETTLE_MS = 260

/** The menu of reason codes a drag can come back with, for the error a caller actually reads. */
const DRAG_REASON_MENU = Object.keys(DRAG_REASONS).join('、')

/**
 * The reason code carried by a failure, dug out of whatever wrappers it collected on the way up.
 *
 * The core raises a `drag` failure with a code on the error itself. By the time it reaches a tool
 * call it may have been re-wrapped, so the message is searched as a fallback — the code is written
 * into the message verbatim precisely so that it survives that, and a caller that branches on it
 * must not be handed `undefined` because something re-threw the error with a prettier text.
 *
 * @param {unknown} error - the thrown value.
 * @returns {string|null} the code, or null when none is recognisable.
 */
function reasonCodeOf(error) {
  const direct = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : null
  if (direct !== null && Object.prototype.hasOwnProperty.call(DRAG_REASONS, direct)) return direct
  const text = message(error)
  for (const code of Object.keys(DRAG_REASONS)) {
    if (text.includes(code)) return code
  }
  return direct
}

/** Turn any thrown value into a message worth showing a caller. */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Require a finite number. */
function requireNumber(value, where) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new ComputerUseError(`computer_mouse: ${where} 需要数字。`)
  return number
}

/**
 * Send one wheel step through the first mouse transport that accepts it.
 *
 * This is the whole of `scroll`, and the whole of one iteration of `scroll_to`: the notification
 * carries `notches * 120` as a single wheel delta, which is the only thing this plugin controls. How
 * far the application scrolls for it is the application's decision, which is why `scroll_to` measures
 * the result instead of counting on it.
 *
 * @param {number} notches - wheel notches, signed; positive is away from the user.
 * @param {string|undefined} requested - a transport the caller insisted on.
 * @returns {Promise<string>} the transport that carried it.
 * @throws {ComputerUseError} when no transport took it.
 */
async function scrollOnce(notches, requested) {
  const order = requested ? [requested] : TRANSPORT_PREFERENCE.mouse
  const failures = []
  for (const transport of order) {
    try {
      if (transport === 'virtualmouse') {
        await virtualMouseInput('scroll', { notches })
        return transport
      }
      if (transport === 'sendinput') {
        await desktop('scroll', { Amount: notches })
        return transport
      }
      throw new ComputerUseError(`未知的输入传输：${transport}`)
    } catch (error) {
      failures.push(`${transport}: ${message(error)}`)
    }
  }
  throw new ComputerUseError(`所有能滚轮的传输都失败：${failures.join(' | ')}`)
}

/**
 * Build the `computer_mouse` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createMouseActions(config, logger) {
  /**
   * Move the pointer and confirm it arrived, trying the mouse transports in order.
   * @param {number} x - screen x.
   * @param {number} y - screen y.
   * @param {string|undefined} requested - a transport the caller insisted on.
   * @returns {Promise<{x: number, y: number, transport: string}>} where the pointer was confirmed.
   */
  async function movePointer(x, y, requested) {
    const order = requested ? [requested] : TRANSPORT_PREFERENCE.mouse
    const failures = []
    for (const transport of order) {
      try {
        if (transport === 'virtualmouse') {
          await virtualMouseInput('move', { x, y })
        } else if (transport === 'sendinput') {
          await desktop('move', { X: Math.round(x), Y: Math.round(y), Duration: 0.05 })
        } else {
          throw new ComputerUseError(`未知的输入传输：${transport}`)
        }
        const at = await desktop('cursor')
        if (Math.abs(at.x - Math.round(x)) > ARRIVAL_TOLERANCE || Math.abs(at.y - Math.round(y)) > ARRIVAL_TOLERANCE) {
          throw new ComputerUseError(`指针未到达目标（停在 ${at.x},${at.y}）`)
        }
        return { x: at.x, y: at.y, transport }
      } catch (error) {
        failures.push(`${transport}: ${message(error)}`)
      }
    }
    throw new ComputerUseError(`所有鼠标传输都没能把指针放到 ${Math.round(x)},${Math.round(y)}：${failures.join(' | ')}`)
  }

  return {
    /**
     * Move the pointer and confirm it arrived.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} where the pointer is.
     */
    async move(args) {
      const x = requireNumber(args.x, '"x"')
      const y = requireNumber(args.y, '"y"')
      const at = await movePointer(x, y, args.transport)
      return { action: 'move', ...at }
    },

    /**
     * Click a screen coordinate, optionally declaring which window it is meant for.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} where the click went.
     */
    async click(args) {
      const x = requireNumber(args.x, '"x"')
      const y = requireNumber(args.y, '"y"')
      const spec = { x, y }
      if (args.handle !== undefined) spec.handle = Number(args.handle)
      if (typeof args.button === 'string' && args.button !== '') spec.button = args.button
      if (Number.isFinite(Number(args.count))) spec.count = Number(args.count)
      if (args.double === true) spec.double = true
      if (args.gapMs !== undefined && args.gapMs !== null) {
        const gapMs = Number(args.gapMs)
        // -1 is the explicit request for the one-batch form, which is tested rather than assumed.
        if (!Number.isFinite(gapMs) || gapMs > 2000 || (gapMs < 0 && gapMs !== -1)) {
          throw new ComputerUseError('computer_mouse click: "gapMs" 要是 0..2000 的毫秒数（按下与抬起之间的间隔），或 -1 表示按下与抬起同一批发送。默认 60。')
        }
        spec.gapMs = gapMs
      }
      if (typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto') spec.transport = args.transport

      const at = await coreClick(spec)
      return {
        action: 'click',
        button: spec.button ?? 'left',
        count: spec.double === true ? 2 : spec.count ?? 1,
        gapMs: Number.isFinite(spec.gapMs) ? spec.gapMs : 60,
        ...at,
      }
    },

    /**
     * Click a position given in a window's client coordinates.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the outcome, with the conversion echoed.
     */
    async click_client(args) {
      const handle = Number(args.handle)
      if (!Number.isFinite(handle) || handle <= 0) {
        throw new ComputerUseError('computer_mouse click_client: 需要 "handle"（窗口句柄）。')
      }
      const client = args.client
      if (client === null || typeof client !== 'object' || !Number.isFinite(Number(client.x)) || !Number.isFinite(Number(client.y))) {
        throw new ComputerUseError('computer_mouse click_client: 需要 "client" {x,y}（客户区坐标，不是屏幕坐标）。')
      }
      const options = {}
      if (typeof args.button === 'string' && args.button !== '') options.button = args.button
      if (Number.isFinite(Number(args.count))) options.count = Number(args.count)
      if (args.double === true) options.double = true
      if (typeof args.gapMs === 'number') options.gapMs = args.gapMs
      if (args.offset !== undefined && args.offset !== null) options.offset = { x: Number(args.offset.x), y: Number(args.offset.y) }
      if (typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto') options.transport = args.transport

      const outcome = await coreClickClient(handle, { x: Number(client.x), y: Number(client.y) }, options)
      return { action: 'click_client', ...outcome }
    },

    /**
     * Press at one point, travel to another in segments, release — and measure whether the picture
     * moved.
     *
     * The evidence is the reason this is an action rather than two `press` calls and a `move`: a
     * gesture that never reached the application leaves the screen byte-identical, and nothing in the
     * injected input's own success says whether that happened. So a frame is taken before the press
     * and another after the release, the two are differenced, and the count is returned. A drag whose
     * button went down, travelled and came up with an unchanged picture says so as NOTHING_CHANGED
     * instead of quietly reporting success.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the path travelled, whether the button came up, and the pixel diff.
     */
    async drag(args) {
      const button = typeof args.button === 'string' && args.button !== '' ? args.button : 'left'
      if (!['left', 'right', 'middle'].includes(button)) {
        throw new ComputerUseError(`computer_mouse drag: "button" 只能是 left、right 或 middle，收到 ${JSON.stringify(args.button)}。`)
      }

      // Screen coordinates, from either space. A drag can be given the same pair of coordinate
      // systems a click can, because the situation is the same one: sometimes the caller has a screen
      // point, and sometimes it has a point from inside the application.
      let toX
      let toY
      let fromX
      let fromY
      const handleArg = args.handle === undefined || args.handle === null ? null : Number(args.handle)
      if (handleArg !== null) {
        if (!Number.isFinite(handleArg) || handleArg <= 0) {
          throw new ComputerUseError('computer_mouse drag: "handle" 必须是正整数窗口句柄。')
        }
      }

      if (args.toClient !== undefined && args.toClient !== null) {
        if (handleArg === null) {
          throw new ComputerUseError('computer_mouse drag: 给了 "toClient" 就必须给 "handle"，否则不知道这是哪个窗口的客户区坐标。')
        }
        const target = await windowByHandle(handleArg)
        if (target === null) {
          throw new ComputerUseError(`computer_mouse drag: 找不到句柄为 ${handleArg} 的窗口，无法换算客户区坐标。`)
        }
        const offset = args.offset === undefined || args.offset === null ? undefined : { x: Number(args.offset.x), y: Number(args.offset.y) }
        const screen = clientToScreen({ x: Number(target.x ?? 0), y: Number(target.y ?? 0) }, { x: requireNumber(args.toClient.x, '"toClient.x"'), y: requireNumber(args.toClient.y, '"toClient.y"') }, offset ?? CONTENT_OFFSET)
        toX = screen.x
        toY = screen.y
      } else {
        toX = requireNumber(args.x, '"x"')
        toY = requireNumber(args.y, '"y"')
      }

      let offset = undefined
      if (args.offset !== undefined && args.offset !== null) {
        offset = { x: Number(args.offset.x), y: Number(args.offset.y) }
      }
      if (args.fromClient !== undefined && args.fromClient !== null) {
        if (handleArg === null) {
          throw new ComputerUseError('computer_mouse drag: 给了 "fromClient" 就必须给 "handle"。')
        }
        const target = await windowByHandle(handleArg)
        if (target === null) {
          throw new ComputerUseError(`computer_mouse drag: 找不到句柄为 ${handleArg} 的窗口，无法换算客户区坐标。`)
        }
        const screen = clientToScreen({ x: Number(target.x ?? 0), y: Number(target.y ?? 0) }, { x: requireNumber(args.fromClient.x, '"fromClient.x"'), y: requireNumber(args.fromClient.y, '"fromClient.y"') }, offset ?? CONTENT_OFFSET)
        fromX = screen.x
        fromY = screen.y
      } else if (args.from !== undefined && args.from !== null) {
        fromX = requireNumber(args.from.x, '"from.x"')
        fromY = requireNumber(args.from.y, '"from.y"')
      }

      const stepsArg = args.steps === undefined || args.steps === null ? null : Math.round(requireNumber(args.steps, '"steps"'))
      if (stepsArg !== null && (stepsArg < 1 || stepsArg > 200)) {
        throw new ComputerUseError('computer_mouse drag: "steps" 要在 1..200 之间（路径切成的段数）。')
      }
      const stepMs = args.stepMs === undefined || args.stepMs === null ? undefined : Math.round(requireNumber(args.stepMs, '"stepMs"'))
      if (stepMs !== undefined && (stepMs < 0 || stepMs > 2000)) {
        throw new ComputerUseError('computer_mouse drag: "stepMs" 要在 0..2000 毫秒之间（每段之间的等待）。')
      }
      const durationMs = args.durationMs === undefined || args.durationMs === null ? undefined : Math.round(requireNumber(args.durationMs, '"durationMs"'))
      if (durationMs !== undefined && (durationMs < 0 || durationMs > 60_000)) {
        throw new ComputerUseError('computer_mouse drag: "durationMs" 要在 0..60000 毫秒之间（整段行程的时长）。')
      }

      if (args.region === undefined || args.region === null) {
        if (args.handle === undefined || args.handle === null) {
          throw new ComputerUseError(
            'computer_mouse drag: 需要 "region"（证明画面动了的对比区域）或 "handle"（整窗对比）。没有它就无法证明这次拖拽真的改变了画面。',
          )
        }
      }
      const region = args.region === undefined || args.region === null ? null : parseRegion(args.region)

      const spec = { toX, toY, button }
      if (fromX !== undefined && fromY !== undefined) {
        spec.fromX = fromX
        spec.fromY = fromY
      }
      if (handleArg !== null) spec.handle = handleArg
      if (stepsArg !== null) spec.steps = stepsArg
      if (stepMs !== undefined) spec.stepMs = stepMs
      if (durationMs !== undefined) spec.durationMs = durationMs
      if (typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto') spec.transport = args.transport

      const shotOptions = region !== null ? { region } : { handle: handleArg }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const beforePath = join(config.screenshotDir, `drag-${stamp}-before.png`)
      const afterPath = join(config.screenshotDir, `drag-${stamp}-after.png`)

      // The "before" frame is taken BEFORE the press, so a change caused by anything at all during
      // the gesture is attributed to the gesture rather than to this capture.
      await capture(beforePath, shotOptions)
      const before = readPngFile(beforePath)

      let outcome = null
      let thrown = null
      try {
        outcome = await coreDrag(spec)
      } catch (error) {
        thrown = error
      }

      // Waited out even on the failing path: a gesture that failed part-way can still have moved
      // something, and reporting "nothing changed" from a frame taken too early would be a lie.
      await new Promise((resolve) => setTimeout(resolve, DRAG_SETTLE_MS))
      await capture(afterPath, shotOptions)
      const after = readPngFile(afterPath)
      const change = difference(before, after)

      // Where the pointer ended up, read rather than assumed: the helper's per-segment trail is the
      // path it asked for, and this is the one position the desktop itself reports afterwards.
      let pointer = null
      try {
        const at = await coreCursor()
        pointer = { x: at.x, y: at.y }
      } catch {
        pointer = null
      }

      const evidence = {
        before: beforePath,
        after: afterPath,
        changedPixels: change.changed,
        totalPixels: change.total,
        percentChanged: Number(((change.changed / change.total) * 100).toFixed(4)),
        meanDelta: Number(change.mean.toFixed(4)),
        maxDelta: change.max,
      }

      if (thrown !== null) {
        const code = reasonCodeOf(thrown) ?? 'TRANSPORT_FAILED'
        const failed = {
          action: 'drag',
          ok: false,
          failureCode: code,
          reason: DRAG_REASONS[code] ?? null,
          message: message(thrown),
          button,
          from: fromX === undefined || fromY === undefined ? null : { x: Math.round(fromX), y: Math.round(fromY) },
          to: { x: Math.round(toX), y: Math.round(toY) },
          handle: handleArg,
          evidence,
          pointer,
          note:
            code === 'NOTHING_CHANGED'
              ? '按钮按下、走过、抬起都执行了，但这段画面一个像素都没变。这有两种可能，本读数分不出哪一种：(a) 应用把这个手势当成了别的东西（或不接受合成输入）；(b) 应用照常处理了它，但目标本身在这段区域没有可见变化 —— 例如画布上没有可拖动的东西、或该控件只在别处显示状态。path 里每一段 requested==observed 说明指针走到了位；要分辨 (a) 与 (b)，换一个"对着拖拽有可见响应"的目标做同一次 drag，或在真实窗口上用硬件鼠标做同一动作。不要只凭这段零变化就断定输入没送达。'
              : '这次拖拽没有执行完，画面差分只是附带信息，不要当作证据。失败原因码在 failureCode 里。',
        }
        logger.info(`computer-use: drag 失败 ${code}（变化像素 ${change.changed}/${change.total}）`)
        return failed
      }

      const unchanged = change.changed === 0
      // Whether the INPUT arrived is a separate question from whether the PICTURE moved, and the
      // per-segment trail already answers the first one: every waypoint compared requested with the
      // position the desktop reported back. Reporting it separately stops the two being conflated.
      const segments = Array.isArray(outcome.path) ? outcome.path : []
      const arrivedSegments = segments.filter((entry) => entry?.arrived === true).length
      const inputArrived = segments.length > 0 && arrivedSegments === segments.length
      const result = {
        action: 'drag',
        ok: !unchanged,
        failureCode: unchanged ? 'NOTHING_CHANGED' : null,
        reason: unchanged ? DRAG_REASONS.NOTHING_CHANGED : null,
        button,
        from: { x: outcome.fromX, y: outcome.fromY },
        to: { x: outcome.toX, y: outcome.toY },
        handle: handleArg,
        target: outcome.target,
        transport: outcome.transport,
        segments: outcome.segments,
        segMs: outcome.segMs,
        holdMs: outcome.holdMs,
        released: outcome.released,
        endedAt: outcome.endedAt,
        path: outcome.path,
        inputArrived,
        waypointsArrived: `${arrivedSegments}/${segments.length}`,
        evidence,
        pointer,
        note: unchanged
          ? `输入层已送达（${arrivedSegments}/${segments.length} 个落点 requested==observed，按钮已抬起），但这块画面一个像素都没变。这不等于应用忽略了手势：目标可能本来就没有可见变化。要判定是"应用不理会"还是"没什么可显示"，换一个对拖拽有可见响应的目标做同一次 drag 来对照。`
          : 'ok=true 只代表按钮按下、走过、抬起并且这段画面确实变了；变的是不是你想要的那个图元，仍然要由调用者看着证据判断。',
      }
      logger.info(
        `computer-use: drag ${outcome.fromX},${outcome.fromY} → ${outcome.toX},${outcome.toY}，${outcome.segments} 段，变化像素 ${change.changed}/${change.total}`,
      )
      return result
    },

    /**
     * Scroll the window under the pointer.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} what was scrolled and how.
     */
    async scroll(args) {
      const notches = Math.round(requireNumber(args.notches, '"notches"'))
      let at = null
      if (args.at !== undefined && args.at !== null) {
        const x = requireNumber(args.at.x, '"at.x"')
        const y = requireNumber(args.at.y, '"at.y"')
        at = await movePointer(x, y, args.transport)
      }

      const transport = await scrollOnce(notches, args.transport)
      return { action: 'scroll', notches, at, transport }
    },

    /**
     * Scroll the view under the pointer one step at a time until a label or a picture appears in the
     * watched rectangle, or until the rectangle stops changing.
     *
     * The loop is explicit because the distance is not the plugin's to decide: one wheel notification
     * carries a delta, and the application turns that into however much movement it wants. So this
     * action measures rather than assumes — every step is captured, searched, and compared with the
     * frame before it, and a rectangle that did not change is the end of the list, reported as such
     * instead of being scrolled again. The matching is the same two channels `computer_locate` offers:
     * OCR text and template correlation, run over one capture so both see the same pixels.
     *
     * It never clicks: what was found is returned as a screen coordinate with its evidence, and the
     * decision to click it stays with the caller.
     *
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the hit, the stop reason, and the per-step trail.
     */
    async scroll_to(args, context) {
      const needles = (Array.isArray(args.needle) ? args.needle : args.needle === undefined || args.needle === null ? [] : [args.needle]).filter(
        (needle) => typeof needle === 'string' && needle.trim() !== '',
      )
      const templateArg = typeof args.template === 'string' ? args.template.trim() : ''
      if (needles.length === 0 && templateArg === '') {
        throw new ComputerUseError('computer_mouse scroll_to: 需要 "needle"（要找的文字）或 "template"（要找的图片）。')
      }

      // Everything that can be refused from the arguments alone is refused here, before a capture, so
      // a malformed call costs nothing and cannot leave the desktop scrolled somewhere unexpected.
      const region = parseRegion(args.region)
      if (region !== null && args.handle !== undefined) {
        throw new ComputerUseError('computer_mouse scroll_to: 请二选一：handle（整窗）或 region（屏幕区域）。')
      }
      if (region === null && args.handle === undefined) {
        throw new ComputerUseError(
          'computer_mouse scroll_to: 需要 "region"（盯着看的屏幕区域）或 "handle"（整窗）。没有它就只能滚，说不出滚到哪、也判断不了有没有滚到底。',
        )
      }
      const handle = args.handle === undefined ? null : Number(args.handle)
      if (handle !== null && (!Number.isFinite(handle) || handle <= 0)) {
        throw new ComputerUseError('computer_mouse scroll_to: "handle" 必须是正整数窗口句柄。')
      }

      const step = args.step === undefined || args.step === null ? -1 : Math.round(requireNumber(args.step, '"step"'))
      if (step === 0) throw new ComputerUseError('computer_mouse scroll_to: "step" 不能是 0。')

      const maxSteps =
        args.maxSteps === undefined || args.maxSteps === null ? DEFAULT_SCROLL_TO_STEPS : Math.round(requireNumber(args.maxSteps, '"maxSteps"'))
      if (maxSteps < 1 || maxSteps > MAX_SCROLL_TO_STEPS) {
        throw new ComputerUseError(`computer_mouse scroll_to: "maxSteps" 要在 1..${MAX_SCROLL_TO_STEPS} 之间。`)
      }

      const noChangePixels =
        args.noChangePixels === undefined || args.noChangePixels === null
          ? DEFAULT_NO_CHANGE_PIXELS
          : Math.round(requireNumber(args.noChangePixels, '"noChangePixels"'))
      if (noChangePixels < 0) throw new ComputerUseError('computer_mouse scroll_to: "noChangePixels" 不能是负数。')

      const minScore = args.minScore === undefined || args.minScore === null ? DEFAULT_MIN_SCORE : requireNumber(args.minScore, '"minScore"')
      if (minScore < 0 || minScore > 1) throw new ComputerUseError('computer_mouse scroll_to: "minScore" 要在 0..1 之间。')

      const engine = typeof args.engine === 'string' && args.engine !== '' ? args.engine : null
      if (engine !== null && !['auto', 'local', 'winrt'].includes(engine)) {
        throw new ComputerUseError('computer_mouse scroll_to: "engine" 只能是 auto、local 或 winrt。')
      }

      // A scale that cannot be searched over would otherwise surface in the middle of the loop, after
      // the pointer had been parked and frames taken: it is knowable from the arguments, so it is
      // refused with them.
      if (args.imageScale !== undefined && args.imageScale !== null) {
        try {
          normaliseScales(args.imageScale)
        } catch (error) {
          throw new ComputerUseError(`computer_mouse scroll_to: "imageScale" 不可用：${message(error)}`)
        }
      }

      const templatePath = templateArg === '' ? null : resolve(context.cwd, templateArg)
      let templateImage = null
      if (templatePath !== null) {
        try {
          templateImage = readPngFile(templatePath)
        } catch (error) {
          throw new ComputerUseError(`computer_mouse scroll_to: 读不出模板图 ${templatePath}：${message(error)}`)
        }
      }

      // A wheel goes to whatever is under the pointer, so the pointer is put where this action is
      // looking before anything moves: an explicit `at`, else the middle of the named window, else
      // the middle of the named rectangle. Watching one rectangle while scrolling another would be a
      // loop that reads correctly and means nothing.
      let at = null
      if (args.at !== undefined && args.at !== null) {
        at = await movePointer(requireNumber(args.at.x, '"at.x"'), requireNumber(args.at.y, '"at.y"'), args.transport)
      } else {
        let box = region
        if (box === null) {
          const location = await windowByHandle(handle)
          if (location === null) throw new ComputerUseError(`computer_mouse scroll_to: 找不到窗口句柄 ${handle}。`)
          box = { x: Number(location.x ?? 0), y: Number(location.y ?? 0), width: Number(location.width ?? 0), height: Number(location.height ?? 0) }
        }
        at = await movePointer(box.x + Math.round(box.width / 2), box.y + Math.round(box.height / 2), args.transport)
      }

      const startedAt = Date.now()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const captureOptions = region !== null ? { region } : { handle }
      const readOptions = {
        scale: args.scale ?? config.ocr.scale,
        language: typeof args.language === 'string' && args.language !== '' ? args.language : config.ocr.language,
        timeoutMs: config.ocr.timeoutMs,
      }
      if (typeof args.engine === 'string' && args.engine !== '') readOptions.engine = args.engine

      const trail = []
      let previous = null
      let steps = 0
      let transport = null
      let stopped = 'max-steps'
      let hit = null
      let matches = []
      let frame = null

      for (let index = 0; index <= maxSteps; index += 1) {
        const shotPath = join(config.screenshotDir, `scroll-to-${stamp}-${String(index).padStart(2, '0')}.png`)
        const shot = await capture(shotPath, captureOptions)
        const image = readPngFile(shot.path)
        frame = shot.path
        const originX = Number(shot.x ?? 0)
        const originY = Number(shot.y ?? 0)
        // The measurement that makes the loop honest: did the last wheel step actually move anything?
        const change = previous === null ? null : difference(previous, image)

        const textMatches =
          needles.length === 0
            ? []
            : findLines((await recogniseImage(shot.path, readOptions)).lines, needles, { match: args.exact === true ? 'exact' : 'contains' }).map((match) => ({
                kind: 'text',
                needle: match.needle,
                text: match.text,
                score: match.score ?? null,
                left: originX + match.x,
                top: originY + match.y,
                width: match.width,
                height: match.height,
                x: originX + match.center.x,
                y: originY + match.center.y,
              }))

        const imageMatches =
          templateImage === null
            ? []
            : matchTemplate(image, templateImage, { minScore, scales: args.imageScale }).matches.map((match) => ({
                kind: 'image',
                image: { x: match.pixel.x, y: match.pixel.y, width: match.width, height: match.height },
                score: match.score,
                difference: match.difference,
                scale: match.scale,
                left: originX + match.pixel.x,
                top: originY + match.pixel.y,
                width: match.width,
                height: match.height,
                x: originX + Math.round(match.pixel.x + match.width / 2),
                y: originY + Math.round(match.pixel.y + match.height / 2),
              }))

        trail.push({
          step: index,
          shot: shot.path,
          changedPixels: change === null ? null : change.changed,
          textHits: textMatches.length,
          imageHits: imageMatches.length,
        })

        if (textMatches.length > 0 || imageMatches.length > 0) {
          // A text hit wins when both channels hit, and the choice is stated rather than implied.
          matches = textMatches.length > 0 ? textMatches : imageMatches
          hit = { ...matches[0], channel: textMatches.length > 0 ? 'text' : 'image' }
          stopped = 'found'
          break
        }

        if (change !== null && change.changed <= noChangePixels) {
          stopped = 'no-change'
          break
        }

        if (index === maxSteps) {
          stopped = 'max-steps'
          break
        }

        transport = await scrollOnce(step, args.transport)
        steps += 1
        previous = image
      }

      let marked = null
      if (stopped === 'found' && hit.channel === 'image' && args.mark !== false) {
        marked = frame.replace(/\.png$/i, '') + '-match.png'
        try {
          writePngFile(
            marked,
            annotateMatches(readPngFile(frame), matches.map((match) => match.image)),
          )
        } catch {
          marked = null
        }
      }

      logger.info(`computer-use: scroll_to 滚了 ${steps} 格（${stopped}），每格变化像素 ${trail.map((entry) => entry.changedPixels).join(', ')}`)

      return {
        action: 'scroll_to',
        found: stopped === 'found',
        hit,
        matches,
        stopped,
        steps,
        notchesSent: steps * step,
        step,
        noChangePixels,
        minScore,
        at,
        region,
        handle,
        transport,
        frame,
        marked,
        trail,
        elapsedMs: Date.now() - startedAt,
        note:
          stopped === 'found'
            ? 'x/y 是命中点在屏幕上的坐标，没有点击——点不点由调用者决定。trail 记着每一步的截图与变化像素数，结论可以复算。'
            : stopped === 'no-change'
              ? `滚了 ${steps} 格之后这个区域不再变化：要么到头了，要么滚轮根本没落在这个区域上（检查 at 或指针位置）。每格变化像素数在 trail 里。`
              : `滚满 ${maxSteps} 格仍未命中，画面也一直在变：目标可能在更远的地方，或者这个区域不是那个滚动容器。`,
      }
    },
  }
}
