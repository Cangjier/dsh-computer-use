/**
 * The single source of truth for what every `computer_*` tool and action does.
 *
 * Two consumers read this and nothing else:
 *
 * 1. **The model-facing schema.** `shared.mjs` derives each tool's `description` and its `action`
 *    enum description from here, so the two can never disagree and no sentence is paid for twice in
 *    the same request.
 * 2. **`computer_guide`.** The full per-action reference is rendered from here on demand:
 *    parameters, required-ness, return shape, cost, the risk it carries, pitfalls, a runnable
 *    example and the actions it is normally chained with.
 *
 * Why a registry instead of prose in each schema module: the surface is charged to the model on
 * every turn, so anything useful only *sometimes* has to be retrievable rather than resident. That
 * matters more here than in most plugins, because almost every entry carries a hazard — real input,
 * real focus, silent failure — and hazards are exactly what a caller must read before acting.
 *
 * Field contract per action:
 *   summary   one line, what it does (shown in the schema)
 *   use       when to reach for it (shown in the schema)
 *   risk      what it does to the machine or the user's session (shown when short)
 *   required  argument names the caller must supply beyond `action`
 *   returns   the shape and meaning of the result
 *   cost      time / process spawns / files written, from the code
 *   gotchas   things that silently produce a wrong-looking result
 *   example   a minimal, runnable argument object
 *   seeAlso   actions normally chained with it
 *
 * @module computer-use/tools/registry
 */

/** Tool order used by `computer_guide {action:"overview"}` and by the test suite. */
export const TOOL_ORDER = [
  'computer_guide',
  'computer_env',
  'computer_screen',
  'computer_window',
  'computer_locate',
  'computer_mouse',
  'computer_keyboard',
]

/** Every tool, every action, with the detail the model needs to decide. */
export const REGISTRY = {
  computer_guide: {
    purpose:
      'The full capability reference for this plugin, read on demand: what every computer_* action does, which arguments it requires, what it returns, what it costs, what it risks, and the order the actions are normally used in.',
    use: [
      'before starting an automation task, to see the whole surface at once (action "overview") or the recommended order for the job you were asked for (action "playbook")',
      'before the first call of any action that touches the pointer or the keyboard: the hazards are written down here and nowhere else',
      'when a step reported success and nothing happened (action "rules" explains the silent-failure model and how to tell the two apart)',
    ],
    avoid: [
      'calling it on every turn: it is a reference, not a step in a routine',
      'using it to decide *what* to do on screen — it only describes the tools',
    ],
    needs: ['nothing: every action here is pure computation over this file'],
    next: ['computer_env {action:"probe"} — see the screen, the windows and the input paths'],
    actions: {
      overview: {
        summary: 'the whole surface in one page: every tool, every action, one line each, with the required arguments marked.',
        use: 'once, when the task is new and you want the complete menu before choosing an approach.',
        required: [],
        returns: '{ text } — a markdown index grouped by tool, each action line carrying what it needs.',
        cost: 'free, no disk, no network, no process spawn.',
        gotchas: [
          'One line per action is deliberately not enough to act from. Read the detailed entry before the first call of an action that moves the pointer or types.',
        ],
        example: { action: 'overview' },
        seeAlso: ['rules', 'playbook', 'tool'],
      },
      playbook: {
        summary: 'the recommended order of actions for a named job, with the arguments each step needs and the mistakes that break it.',
        use: 'when you have the user request but not yet a plan: it turns "click the 开始演示 button in the browser" into an ordered, guarded sequence.',
        required: [],
        returns: '{ text } — with no "job", the list of recipes and what each is for; with a "job" id, the full ordered recipe including the branches for a missing device transport, a window that will not come to the front, and a label OCR cannot find.',
        cost: 'free.',
        gotchas: [
          'A recipe is advice about ordering, not a routine executor: this plugin has no "do the task" action, by design. Every step is still yours to choose and to check.',
        ],
        example: { action: 'playbook', job: 'find-and-click-a-label' },
        seeAlso: ['overview', 'rules'],
      },
      rules: {
        summary: 'the rules that apply to every task: what this plugin refuses to decide, the silent-failure model, the coordinate systems, the transport trade-offs, cost, and a symptom-to-action troubleshooting table.',
        use: 'before the first action of a session, and whenever a step behaved oddly.',
        required: [],
        returns: '{ text } — markdown: do/don\'t list, hazards in order of blast radius, the cost table, coordinate rules, and a troubleshooting table mapping symptom to the action that diagnoses it.',
        cost: 'free.',
        gotchas: [
          'The most expensive mistakes it prevents are aimed at the wrong window (real input goes to whatever is in front) and clicking on a label that was not found.',
        ],
        example: { action: 'rules' },
        seeAlso: ['overview', 'playbook'],
      },
      tool: {
        summary: 'one tool in full: purpose, when to use it and when not to, every action with its required arguments, returns, risk, cost, pitfalls and an example.',
        use: 'before the first call of a tool, or when choosing between two tools that sound similar.',
        required: ['tool'],
        returns: '{ text } — one section per action of that tool, plus that tool\'s arguments with their meaning and which actions use them.',
        cost: 'free.',
        gotchas: [
          'The argument reference is generated from the live schema, so it is exact; the "required" flags are the ones the action handler actually enforces.',
        ],
        example: { action: 'tool', tool: 'computer_mouse' },
        seeAlso: ['action', 'overview'],
      },
      action: {
        summary: 'one action in full, including the arguments only that action uses and a minimal runnable example.',
        use: 'when you know the tool but not the exact arguments, or before an action that carries a risk.',
        required: ['tool', 'name'],
        returns: '{ text } — the action entry plus every argument it accepts (marked required or optional, with defaults and meaning).',
        cost: 'free.',
        gotchas: [
          'The action name goes in "name", not in "action": "action" selects this reference action, "name" names the action you are asking about.',
        ],
        example: { action: 'action', tool: 'computer_locate', name: 'click_text' },
        seeAlso: ['tool', 'overview'],
      },
    },
  },

  computer_env: {
    purpose:
      'Facts about this machine as an automation target: how big the screen is, where the pointer is, which window is in front, which input paths actually exist, and where the helper scripts live. None of it acts — the one action that touches the pointer says so in its name.',
    use: [
      'first, before any input action, so a coordinate or a transport choice is made on facts rather than assumptions',
      'when input appears to do nothing: the transport report is what separates "the device is missing" from "the device accepted the input and the system ignored it"',
    ],
    avoid: [
      'do not call verify_pointer to answer a question that probe already answers: it moves the user\'s real pointer',
      'do not treat a transport as working because probe says it is available — availability means the device opened, not that input arrives',
    ],
    needs: ['Windows PowerShell 5.1 (present on every supported machine); the virtual HID client only for the device transports'],
    next: ['computer_window {action:"find"} to pick a target', 'computer_locate {action:"find"} to find a label'],
    actions: {
      probe: {
        summary: 'the screen size and virtual desktop, the pointer position, the foreground window, the availability of each input transport, and the paths of the helper scripts and the virtual HID client.',
        use: 'as the first call of a session, and again after installing or removing a transport.',
        required: [],
        returns:
          '{ ok, screen{width,height,virtualX,virtualY,virtualWidth,virtualHeight}, cursor{x,y}, foreground{handle,pid,title,...}, input{preference,preferenceOverridden,virtualKeyboard{available,reason},virtualMouse{...},sendInput,driver}, paths{desktopScript,client,clientPresent,ocrScript}, repair, ocr{language,scale}, problems[] }',
        cost: 'about half a second: four short PowerShell spawns, no input injected, nothing written to disk. A missing client adds one more spawn, to ask the driver for its state.',
        gotchas: [
          'It does NOT move the pointer: the availability answers come from opening each device and from a verdict already cached this process, not from a canary.',
          'A transport can be reported available and still deliver nothing to a target that filters synthetic input; verify_pointer is the only action that answers the stronger question.',
          'The coordinates are the ones Windows reports to this process; on a display scaled above 100% they can differ from physical pixels (unverified on this machine).',
          'Losing the client is not losing the driver. The client is a build product that .gitignore excludes, so any working-tree cleanup deletes it, while the driver stays installed and running; when it is missing, this action asks the driver for its state and returns the repair that fits, because rebuilding the driver, reinstalling it and rebooting would restore a file that one compile produces.',
        ],
        example: { action: 'probe' },
        seeAlso: ['transports', 'verify_pointer', 'computer_window'],
      },
      transports: {
        summary: 'the input paths in detail: what each one is, whether it is usable now, why not when it is not, the order they are tried in, and the exact commands that install the missing ones.',
        use: 'when input goes nowhere, or when a target is known to ignore synthetic input and a different path is needed.',
        required: [],
        returns: '{ preference{mouse[],keyboard[]}, preferenceOverridden, transports[{id,kind,what,available,reason,install[]}], clientPresent, driver{installed,running,state}, repair{scope,summary,steps[]}, componentDir }',
        cost: 'two or three PowerShell spawns plus one client probe each for the device transports; one more spawn when something is wrong, to ask the driver for its state.',
        gotchas: [
          'SendInput is always available: it needs no driver, and it is the path a hardened target may ignore. "Available" is therefore not the same as "will work here".',
          'Once verify_pointer has returned a negative verdict, the virtual keyboard is dropped from the automatic order for the rest of the process, and asking for it by name fails loudly instead of typing into nothing.',
          'The install steps are computed from this machine rather than fixed. With the driver already installed and running, only the client is rebuilt: no WDK, no driver reinstall, no reboot. The driver is queried only when something is actually wrong, so a healthy machine pays no extra spawn.',
          'A missing client is the common fault, not a broken driver: the client is a 54 KB build product under components/vhfkey/out, and every working-tree cleanup deletes it.',
        ],
        example: { action: 'transports' },
        seeAlso: ['probe', 'verify_pointer'],
      },
      verify_pointer: {
        summary: 'the pointer canary: move the real pointer a short distance, read the position back, put it back where it was, and report whether the device actually moves anything.',
        use: 'when a click or a keystroke reported success and nothing happened — this is what distinguishes a dead transport from a wrong coordinate.',
        risk: 'MOVES THE USER\'S POINTER. It travels about 6% of the screen and returns, but the pointer genuinely moves and anything under it is passed over.',
        required: [],
        returns: '{ works, reason, origin, target, arrived } — the verdict is cached for the process, so later calls are free.',
        cost: 'two device writes and three position reads: well under a second.',
        gotchas: [
          'A negative verdict is not harmless: it also removes the virtual keyboard from the automatic order, because that device reports success for keystrokes that never arrive.',
          'It only tests the virtual HID mouse path. A working canary says nothing about SendInput.',
        ],
        example: { action: 'verify_pointer' },
        seeAlso: ['transports', 'computer_mouse'],
      },
    },
  },

  computer_screen: {
    purpose:
      'Looking at the screen without touching it: capture a region or a window as a PNG, read the pointer position, and read the display geometry. It is the observation half of the loop the caller runs — look, decide, act, look again.',
    use: [
      'before deciding where to click, and after acting, to confirm what happened',
      'when a page or a dialog has to be read as an image rather than as text',
    ],
    avoid: [
      'do not screenshot in a tight loop: each capture is a process spawn and a file write, and the caller has to look at the result anyway',
      'do not use a full-screen capture when a window capture or a region will do: a smaller image is faster to capture and easier to read, and OCR does better on a crop',
    ],
    needs: ['Windows PowerShell 5.1; nothing else'],
    next: ['computer_locate {action:"read"} to turn a capture into text', 'computer_mouse {action:"click"} to act on what you saw'],
    actions: {
      screenshot: {
        summary: 'capture the whole virtual desktop, one window, or a rectangle, as a PNG, and report the rectangle that was captured.',
        use: 'to see the current state before acting, and to confirm the state after acting.',
        required: [],
        returns: '{ path, x, y, width, height } — the absolute path of the PNG and the screen rectangle it covers.',
        cost: 'roughly 150–300 ms: one PowerShell spawn plus the encode and the file write.',
        gotchas: [
          'Without a path the capture goes to a unique file under the configured screenshot directory (tmp/screens by default), so nothing is overwritten — those images are scratch and safe to delete.',
          'A window capture uses the window\'s own frame: a window partly off-screen is captured as it is, not as it looks on the desktop, and its coordinates are reported so a client-to-screen conversion can follow.',
          'The image is a real file on disk; read it as an image if the question is "what does this look like", and as OCR text if the question is "what does it say".',
        ],
        example: { action: 'screenshot', handle: 132456, path: 'tmp/screens/before.png' },
        seeAlso: ['size', 'computer_locate', 'computer_window'],
      },
      cursor: {
        summary: 'the pointer\'s current position in screen coordinates.',
        use: 'to confirm that a move landed, or to return the pointer somewhere specific afterwards.',
        required: [],
        returns: '{ x, y } — the pointer\'s position in screen coordinates.',
        cost: 'one short PowerShell spawn, tens of milliseconds; injects nothing.',
        gotchas: ['This is a read. The actions that move the pointer already report where it arrived, so this is for checking between steps rather than after every move.'],
        example: { action: 'cursor' },
        seeAlso: ['screenshot', 'verify_pointer'],
      },
      size: {
        summary: 'the primary display size and the virtual desktop metrics.',
        use: 'before computing coordinates: clamping a click to the screen, or converting between a window\'s bounds and the desktop.',
        required: [],
        returns: '{ width, height, virtualX, virtualY, virtualWidth, virtualHeight }',
        cost: 'one PowerShell spawn, tens of milliseconds.',
        gotchas: ['The virtual desktop origin can be negative on a multi-monitor layout, so a coordinate is not automatically inside the primary display just because it is positive.'],
        example: { action: 'size' },
        seeAlso: ['screenshot', 'computer_window'],
      },
    },
  },

  computer_window: {
    purpose:
      'Finding, identifying and bringing forward the window an action is meant for, plus the arithmetic that turns a window\'s client coordinates into screen coordinates. Real input goes to whatever is in front, so this is the tool that makes "in front" a fact rather than an assumption.',
    use: [
      'to resolve a window by title before acting, so the click carries a handle and is therefore guarded',
      'when the caller has coordinates relative to a page or a control rather than to the screen',
    ],
    avoid: [
      'do not click by bare screen coordinates when a handle is known: without the handle there is no foreground check and no ownership check',
      'do not assume the content offset: it is measured, and it depends on the window',
    ],
    needs: ['Windows PowerShell 5.1'],
    next: ['computer_mouse {action:"click"} with the handle', 'computer_locate {action:"find"} inside that window'],
    actions: {
      windows: {
        summary: 'every visible top-level window with its handle, process id, title and bounds.',
        use: 'to see what is on screen at all, or to pick a target by reading titles.',
        required: [],
        returns: '{ windows[{ handle, pid, title, x, y, width, height }] }',
        cost: 'one PowerShell spawn plus the enumeration: tens of milliseconds.',
        gotchas: [
          'Only visible top-level windows appear. A modal dialog owned by a window, a tray popup or a child control is not listed, even though it can be clicked.',
          'Titles are the window text, not the document title a browser tab shows: for a browser, match a distinctive part of the page title or find the label inside the page instead.',
        ],
        example: { action: 'windows' },
        seeAlso: ['find', 'foreground'],
      },
      find: {
        summary: 'the first window whose title contains a string, or whose process id and minimum width match.',
        use: 'to turn a human description — "the Chrome window showing the dashboard" — into a handle to act on.',
        required: [],
        returns: '{ window: {...}|null } — the first match in enumeration order, or null.',
        cost: 'one enumeration, tens of milliseconds.',
        gotchas: [
          'Matching is a case-insensitive substring test on the title, and the FIRST match wins: with several similar windows, list them with "windows" and choose by handle instead of guessing.',
          'A null answer is a fact, not an error: nothing matched. Do not fall back to clicking a remembered coordinate.',
        ],
        example: { action: 'find', title: 'dashboard' },
        seeAlso: ['windows', 'foreground', 'focus'],
      },
      foreground: {
        summary: 'the window that currently has the foreground.',
        use: 'to verify that a focus call landed, or to find out where the input you are about to send will actually go.',
        required: [],
        returns: '{ handle, pid, title, x, y, width, height }',
        cost: 'one PowerShell spawn, tens of milliseconds.',
        gotchas: ['Windows can refuse a focus change; the foreground window is the authority, and this is how you check it rather than assuming the call worked.'],
        example: { action: 'foreground' },
        seeAlso: ['focus', 'windows'],
      },
      focus: {
        summary: 'bring a window to the front, and report which window is in front afterwards.',
        use: 'before any input aimed at a specific window: click and click_text check the foreground themselves, but typing does not.',
        required: ['handle'],
        returns: '{ requested, foreground, focused } — focused is false when Windows kept another window in front.',
        cost: 'two short PowerShell spawns.',
        risk: 'takes the user\'s focus: whatever they were typing into loses it, and the window is raised above others.',
        gotchas: [
          'A window can refuse to come forward, and the answer says so: check "focused" rather than assuming, because the next keystroke goes to whatever really is in front.',
          'Some applications restore the previous foreground window a moment later; taking a screenshot first and acting immediately after is more reliable than focusing long in advance.',
        ],
        example: { action: 'focus', handle: 132456 },
        seeAlso: ['foreground', 'computer_keyboard'],
      },
      calibrate: {
        summary: 'the window\'s content offset: compute it from a click the application reported, or perform the measuring click when the application has not reported one yet.',
        use: 'when the caller has client coordinates (a browser\'s getBoundingClientRect, an accessibility API) and needs screen coordinates, or the other way round.',
        required: ['handle'],
        returns:
          'With "arrived": { offset, arrived, client, note } — pure arithmetic, nothing is clicked. Without it: { aim, provisional, clicked, note } and the caller reports the arrival back through a second call.',
        cost: 'the computing form is free; the probing form is one move and one click plus a settle.',
        risk: 'the probing form clicks the real desktop at the provisional position — a point the caller has said is known to the application.',
        gotchas: [
          'The offset is NOT a constant: measured at (11,80) for a window at (0,0) and (35,104) for the same window at (24,24). Deriving it from a fixed chrome height is what aims clicks one window-origin too far down and right.',
          'A measurement failure and a broken input path look identical from here: if the application never reports the arrival, the click may not have arrived at all. verify_pointer separates those two cases.',
        ],
        example: { action: 'calibrate', handle: 132456, client: { x: 200, y: 120 }, arrived: { x: 200, y: 120 } },
        seeAlso: ['computer_mouse', 'computer_window'],
      },
    },
  },

  computer_locate: {
    purpose:
      'Turning pixels into words and coordinates: read everything on screen with its boxes, find the line that says what you are looking for, or go straight to clicking it. This is how a label becomes a click point without the caller knowing any coordinates in advance.',
    use: [
      'whenever the target is described by its text rather than by a coordinate',
      'before clicking anything whose position you would otherwise have to guess',
      'to confirm what a window says after an action, without reading the image yourself',
    ],
    avoid: [
      'do not use it as a data extractor: the recogniser is a locator, and it misreads small mixed-script text',
      'do not screen-scrape what an application can tell you directly — a browser can report its own layout, and that is exact',
    ],
    needs: ['Windows PowerShell 5.1 and the OCR capability Windows ships; nothing to install'],
    next: ['computer_mouse {action:"click_text"} or the click_text action here', 'computer_screen {action:"screenshot"} to look at the same moment as an image'],
    actions: {
      read: {
        summary: 'capture the screen, a window or a region, read every line of text on it, and return each line with its box in screen coordinates.',
        use: 'to find out what is on screen when you do not know what to look for yet, and to see how the recogniser split the text.',
        required: [],
        returns: '{ shot, engine, language, lineCount, elapsedMs, lines[{ text, x, y, width, height, box }], text }',
        cost: 'one capture plus one recognition: roughly 0.3–0.7 s for a full screen, less for a window or a region.',
        gotchas: [
          'Matching later against this text is case- and space-insensitive, but the text itself is what the recogniser produced: `TypeScript` came back as `TvoeScriDt` at small sizes, and CJK text is sometimes split into glyphs.',
          'Every call takes a fresh capture, so the returned text describes the screen at that moment and nothing later. Screen state moves.',
        ],
        example: { action: 'read', handle: 132456 },
        seeAlso: ['find', 'computer_screen'],
      },
      find: {
        summary: 'look for one or more strings on screen and return every line that matches, with the screen coordinate of its centre.',
        use: 'the usual way to turn "click the 开始演示 button" into a coordinate.',
        required: ['needle'],
        returns: '{ found, matches[{ needle, text, x, y, left, top, width, height }], shot, lineCount, elapsedMs } — x and y are the centre of the matched line, in screen coordinates.',
        cost: 'one capture plus one recognition, about 0.3–0.7 s for a full screen.',
        gotchas: [
          'Matching ignores case and the spaces some recognisers insert between CJK glyphs, so neither is a reason to retry with different text.',
          'Several controls can share a label; the matches are returned in reading order, and choosing among them is the caller\'s decision.',
          'A miss is a fact about this capture, and the recogniser is the weak link: a smaller region and a larger scale read small text better than a full screen does.',
        ],
        example: { action: 'find', needle: ['开始演示', 'Start'], handle: 132456 },
        seeAlso: ['read', 'click_text'],
      },
      click_text: {
        summary: 'find a label and click it, refusing to click at all when the label is not found.',
        use: 'the whole point of the plugin: the caller names a control and the pointer goes to it, with no coordinate arithmetic in between.',
        risk: 'moves the pointer and clicks the real desktop; with a handle the target window is raised to the front first.',
        required: ['needle'],
        returns: '{ clicked, target, at, reason? } — clicked:false with a reason when the label was missing, and nothing was clicked.',
        cost: 'one capture, one recognition, then a guarded click: about a second, plus whatever the click itself triggers.',
        gotchas: [
          'It refuses rather than guessing: no fallback coordinate, no "nearest match", no click through a covering window. A wrong click in an unknown application is worse than no click.',
          'With a handle, the window must really be in front or the action fails before clicking — a window behind another can be captured but not clicked.',
          'The matched line is a line of text, not necessarily a button: a label next to a control matches too, and the click lands on the text. Confirm with a screenshot afterwards.',
        ],
        example: { action: 'click_text', needle: '开始演示', handle: 132456 },
        seeAlso: ['find', 'computer_mouse'],
      },
    },
  },

  computer_mouse: {
    purpose:
      'Moving the real pointer and pressing its buttons, with the guard rails that make a click land where it was aimed: the pointer is moved first, its arrival is confirmed, and a click aimed at a window is withheld unless that window is in front and owns the point.',
    use: [
      'to act on a coordinate you obtained from computer_locate, from a window\'s own layout, or from a previous capture',
      'to scroll a document or a list when the target is not addressable by text',
    ],
    avoid: [
      'do not click by coordinates you have not confirmed: a click always "succeeds", and the damage is done by where it landed',
      'prefer click_text when the target has a label: it cannot land on the wrong thing, because it refuses when the label is absent',
    ],
    needs: ['Windows PowerShell 5.1; the virtual HID client only for the device transports (SendInput works without it)'],
    next: ['computer_screen {action:"screenshot"} or computer_locate {action:"read"} to confirm what happened'],
    actions: {
      move: {
        summary: 'move the pointer to a screen coordinate and confirm it arrived.',
        use: 'to hover, to prepare a drag, or to park the pointer before a capture so it is not covering the thing you want to see.',
        risk: 'moves the user\'s real pointer.',
        required: ['x', 'y'],
        returns: '{ x, y, transport } — where the pointer was confirmed to be, and which path put it there.',
        cost: 'one write plus one position read per transport attempted: tens of milliseconds.',
        gotchas: [
          'A transport that cannot position itself is skipped rather than trusted: the arrival check allows three pixels, because absolute positioning quantises the desktop onto 0..32767.',
          'Failing this action means no path could place the pointer, which usually also means clicking is impossible: run verify_pointer to see which device is dead.',
        ],
        example: { action: 'move', x: 640, y: 420 },
        seeAlso: ['click', 'scroll', 'computer_env'],
      },
      click: {
        summary: 'click a screen coordinate, optionally declaring which window the click is meant for.',
        use: 'the general-purpose action, once a coordinate is known and confirmed.',
        risk: 'real click on the real desktop: it activates whatever is under the point.',
        required: ['x', 'y'],
        returns: '{ x, y, transport, owner, front } — the position the pointer was confirmed at, the window that owns the point, and the window that was in front.',
        cost: 'guards cost one spawn each (focus, foreground, owner lookup), then the move and the click: a few hundred milliseconds in total.',
        gotchas: [
          'With a handle the window is raised and checked first, and the click is withheld if the foreground window is not the target — a click sent while another window is in front goes to that other window.',
          'The owner check catches a target that is fully visible but covered: the click would have gone through to whatever is on top.',
          'Double-clicking is requested as a double click rather than two clicks, because a target may not pair two separate presses.',
        ],
        example: { action: 'click', x: 640, y: 420, handle: 132456, button: 'left' },
        seeAlso: ['click_client', 'computer_locate', 'move'],
      },
      click_client: {
        summary: 'click a position in a window\'s client coordinates, converting it to the screen first.',
        use: 'when the coordinate came from the application itself — a browser\'s getBoundingClientRect, an accessibility API, a recorded client point.',
        risk: 'real click, and the window is raised to the front first.',
        required: ['handle', 'client'],
        returns: '{ ...clickResult, client, windowOrigin, offset, screen } — the conversion is echoed so the arithmetic can be checked.',
        cost: 'one extra window lookup on top of click.',
        gotchas: [
          'The content offset defaults to the measured value for a browser on this machine; it is not a constant, and calibrate is how it is obtained for a different window.',
          'Client coordinates start at the content area, not at the window frame: a coordinate copied from a screenshot is a SCREEN coordinate and must not be passed here.',
        ],
        example: { action: 'click_client', handle: 132456, client: { x: 200, y: 120 } },
        seeAlso: ['click', 'computer_window'],
      },
      scroll: {
        summary: 'scroll the window under the pointer by a number of notches.',
        use: 'to reach content that is off-screen, or to prove that a panel actually scrolls.',
        risk: 'scrolls whatever is under the pointer: the pointer is moved to the given position first when one is supplied.',
        required: ['notches'],
        returns: '{ notches, at, transport } — positive notches scroll away from the user (content moves up).',
        cost: 'one device write, tens of milliseconds; no capture.',
        gotchas: [
          'The sign convention is the one the device declares: positive is away from the user, which is the same in both transports.',
          'Without a target position the scroll lands wherever the pointer happens to be, which may be a different window from the one you meant.',
        ],
        example: { action: 'scroll', notches: -3, at: { x: 640, y: 500 } },
        seeAlso: ['click', 'computer_locate'],
      },
    },
  },

  computer_keyboard: {
    purpose:
      'Typing real text and pressing real keys, into whatever window has the focus — or into a named window, which is raised and verified first so a keystroke cannot land in the wrong application.',
    use: [
      'to fill a field the caller has already located and clicked',
      'to send shortcuts and navigation keys (Enter, Tab, Ctrl+A) that no text field can express',
    ],
    avoid: [
      'do not type without naming a window when the desktop is not under your control: the text goes to whatever is in front',
      'do not type a password or a secret into a window whose identity you have not verified by title or by a fresh capture',
    ],
    needs: ['Windows PowerShell 5.1; the virtual HID client only for the device transport'],
    next: ['computer_locate {action:"read"} to confirm the text arrived', 'computer_keyboard {action:"key", chord:"{ENTER}"} to commit it'],
    actions: {
      type: {
        summary: 'type text into the focused window, or into a named window that is raised and verified first.',
        use: 'after clicking the field the text belongs in.',
        risk: 'types into whatever has the focus; the text is delivered as real keystrokes and cannot be undone by the plugin.',
        required: ['text'],
        returns: '{ transport, detail } — which path actually typed it.',
        cost: 'one process spawn for the whole string on the device path; the SendInput path paces keystrokes itself.',
        gotchas: [
          'With no handle there is no guard: confirm the focus with computer_window {action:"foreground"} first, or pass a handle and let the action raise and check it.',
          'Chinese text only reaches the screen through SendInput: the virtual HID client\'s type is an ASCII key table that fails loudly on an unmapped character, so the action falls through to SendInput. The transport report says which path actually typed.',
          'Nothing checks that the characters landed: read the field back if the text matters.',
        ],
        example: { action: 'type', text: 'hello world', handle: 132456 },
        seeAlso: ['key', 'computer_window', 'computer_locate'],
      },
      key: {
        summary: 'press one key or one chord: a key name, or the SendKeys spelling of a combination.',
        use: 'to submit, to tab between fields, to select all, or to send a key no text can express.',
        risk: 'real keystrokes into the focused window; a chord can trigger anything the application binds to it.',
        required: ['chord'],
        returns: '{ transport, detail } — which path sent it.',
        cost: 'one process spawn, tens of milliseconds.',
        gotchas: [
          'One chord per call. A sequence such as Ctrl+A then Delete is two calls, and the caller sees the result of the first before committing to the second.',
          'The SendKeys grammar is accepted and translated: `^a` is Ctrl+A, `%{F4}` is Alt+F4, `{ENTER}` is Enter. Anything the translator does not recognise is passed through untouched to the SendInput path.',
          'With a handle the window is raised and checked first; without one the chord goes to whatever has the focus.',
        ],
        example: { action: 'key', chord: '^a', handle: 132456 },
        seeAlso: ['type', 'computer_window'],
      },
    },
  },
}

/**
 * Look up one tool's registry entry.
 *
 * @param {string} tool - tool name.
 * @returns {object|undefined} the entry, or undefined when the tool is not registered in this file.
 */
export function lookupTool(tool) {
  return Object.prototype.hasOwnProperty.call(REGISTRY, tool) ? REGISTRY[tool] : undefined
}

/**
 * Look up one action's registry entry.
 *
 * @param {string} tool - tool name.
 * @param {string} action - action name.
 * @returns {object|undefined} the entry, or undefined when either name is unknown.
 */
export function lookupAction(tool, action) {
  const entry = lookupTool(tool)
  if (entry === undefined) return undefined
  return Object.prototype.hasOwnProperty.call(entry.actions, action) ? entry.actions[action] : undefined
}

