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
  'computer_ocr_read',
  'computer_mouse',
  'computer_keyboard',
  'computer_tray',
  'computer_script',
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
          'The device transports are tried LAST, and that is the intended order rather than a degradation: SendInput needs no build, no administrator and no reboot, while reaching the device costs a compiled client, an installed driver and a reboot. Name "virtualmouse" or "virtualkbd" explicitly to reach for the device, which is what a target known to ignore synthetic input requires — and since SendInput does not fail loudly, naming it is the only way it is ever reached.',
          'Once verify_pointer has returned a negative verdict, the virtual keyboard is dropped from the automatic order for the rest of the process, and asking for it by name fails loudly instead of typing into nothing.',
          'The install steps are computed from this machine rather than fixed. With the driver already installed and running, only the client is rebuilt: no WDK, no driver reinstall, no reboot. The driver is queried only when something is actually wrong, so a healthy machine pays no extra spawn.',
          'A missing client is the common fault, not a broken driver: the client is a 54 KB build product under components/vhfkey/out, and every working-tree cleanup deletes it.',
        ],
        example: { action: 'transports' },
        seeAlso: ['probe', 'verify_pointer'],
      },
      build: {
        summary: 'compile the user-mode client the device transports submit reports through, and report the environment gaps when this machine cannot build it.',
        use: 'when the device transport is needed but its client binary is missing. The client is a build product, so any working-tree cleanup deletes it while the installed driver keeps running — which leaves both device transports reporting unavailable for no reason the rest of this tool can see.',
        required: [],
        returns: '{ ok, scope, reason, clientPresent, built, package, gaps[{id,what,fix,looked}], driverGaps[], driver{installed,running,state}, detail, next }',
        cost: 'one PowerShell spawn, plus about a second of compiling when the environment is complete. No input is injected and nothing outside the plugin is changed.',
        gotchas: [
          'It needs no WDK, no administrator and no reboot: the client links against the Windows SDK alone, and a driver that is already installed needs no rebuild.',
          'A failure here is data, not an exception. The build script checks every requirement before compiling and reports what is missing as gap ids, so read gaps — each entry says what is absent, where it looked, and what installs it — rather than parsing detail.',
          'scope:"driver" additionally compiles the driver package, which does need the WDK. Installing that package is deliberately not done here: it needs an administrator, changes the boot configuration for test signing, and ends in a reboot.',
          'Building proves the client compiles and can open the driver interface. It does not prove input arrives, and an already-installed driver is not rebuilt by this action.',
        ],
        example: { action: 'build' },
        seeAlso: ['transports', 'verify_pointer'],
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
      dpi: {
        summary:
          'which coordinate space this machine is in: the helper process\'s DPI awareness, the desktop in both physical and logical pixels, the scale factor between them, and one real capture\'s size.',
        use: 'before trusting any coordinate arithmetic on a display scaled above 100%, and whenever a screenshot and a click appear to disagree about a position.',
        required: [],
        returns:
          '{ awareness, awarenessCode, systemDpi, deviceCapsDpi, logical{width,height}, physical{width,height}, capture{width,height}, scale{x,y}, pointerSpace, monitors[], mixedScale, warnings[], space{...} } — space is the same model the coordinate conversions use.',
        cost: 'one PowerShell spawn, a few hundred milliseconds including one real capture that is deleted immediately.',
        gotchas: [
          'DPI awareness is a property of a process, not of the screen, so this is measured from inside the process that will do the clicking rather than derived from the display settings.',
          'A DPI-unaware process is shown a smaller desktop and reports the pointer in it; that is not an error, it is why this action exists. On this machine the same pointer reads (870,410) unaware and (1088,513) per-monitor aware.',
          'The scale is derived from measured sizes, not from the DPI numbers, because the sizes are what the pixels actually are and they include every effect along the way.',
          'It reports mixedScale when the monitors disagree: on such a desktop one global scale is wrong somewhere, and coordinate conversions have to be per-monitor.',
        ],
        example: { action: 'dpi' },
        seeAlso: ['calibrate', 'computer_screen'],
      },
      calibrate: {
        summary:
          'measure where a screenshot\'s pixels really are on the screen, by drawing a reference cursor mark at a known position, capturing it, and fitting the mapping from five measured correspondences.',
        use: 'before aiming clicks from image coordinates when the arithmetic is not enough: a virtual display, a resampled capture, mixed monitor scaling, or any setup where an image coordinate and a click coordinate could differ by more than a pixel.',
        risk:
          'MOVES THE USER\'S POINTER several times across the screen, in a rectangle inset from the edges, and returns it to where it was. Each probe writes two screenshots of the desktop, and both are deleted unless keepScreenshots is set.',
        required: [],
        returns:
          '{ ok, mapping{imagePerPointerX,imagePerPointerY,offsetX,offsetY,scale,samples}, residualPx, probes[], space, warnings[], errors[] } — space is a verified coordinate space usable directly by the conversions.',
        cost: 'ten screenshots and five moves: about 6–15 seconds on this machine.',
        gotchas: [
          'It needs the capture to include the desktop it is measuring. CopyFromScreen does not draw the real cursor, so this action draws a reference mark at the pointer\'s own position instead — which is why it works, and why it cannot work on a capture path that bypasses this helper.',
          'A residual above a few pixels means the mapping is not linear or the desktop was moving: read residualPx before trusting a converted coordinate, and re-run on a still screen if it is large.',
          'One correspondence gives a translation only, and that case is reported as scale:"assumed" — never read it as a measured scale.',
          'It measures the whole virtual desktop by default; pass a region to restrict the probes to the window that matters.',
          'capture:"window" measures something different and equally necessary: a window capture\'s own bitmap origin. GetWindowRect and CopyFromScreen disagree about where a window is — measured here, a control Win32 reports at screen (72,241) is drawn about 60 px lower in the bitmap — so a coordinate read off a window capture must be corrected by the measured bitmap origin rather than by the window rectangle.',
        ],
        example: { action: 'calibrate' },
        seeAlso: ['dpi', 'computer_screen'],
      },
      desktop: {
        summary:
          'is the desktop this process is looking at the one the user is on: the name of the input desktop and of this thread\'s desktop, whether the shell and a foreground window exist, and a reason when the answer is no.',
        use: 'before interpreting "the click did nothing" or a pixel diff of exactly 0. On a locked session the input desktop is Winlogon, where injected input is discarded and every capture is of the lock screen; those readings describe a desktop nobody is looking at, and no amount of input plumbing will change them.',
        required: [],
        returns:
          '{ interactive, inputDesktop, threadDesktop, shellWindow, foreground{handle,pid,class,title,rect,topmost,classIsOverlay}, reason } — reason is empty only when interactive is true.',
        cost: 'one PowerShell spawn, a few hundred milliseconds, read-only.',
        gotchas: [
          'interactive:true says the desktop is in front of a user. It does NOT say a particular control will react to a click: an embedded browser pane is a real NX window that shows nothing when clicked.',
          'A helper on a different desktop than the input desktop can still take a screenshot; that is exactly why this reports both names rather than only succeeding or failing.',
        ],
        example: { action: 'desktop' },
        seeAlso: ['click_guard', 'verify_input', 'computer_mouse'],
      },
      click_guard: {
        summary:
          'would a click at this point reach the window it is meant for: whether that window holds the foreground, whether the point at those coordinates actually belongs to it, and a named reason when it would not.',
        use: 'before injecting a click into an application, and whenever a caller needs the difference between "the click missed" and "the click hit something else". It is the read-only half of what computer_mouse {action:"click"} enforces.',
        required: ['x', 'y'],
        returns:
          '{ allow, reason, x, y, expected, foreground{...}, hit{...}, owner{...}, expectedWindow{...} } — hit is the window at the point, owner is its top-level ancestor.',
        cost: 'one PowerShell spawn, read-only, under a second.',
        gotchas: [
          'allow:false is the guard working, not an error. Input goes to the window that holds the foreground, so a click sent while something else is in front damages that something else and still reports success.',
          'classIsOverlay and topmost are named on purpose: a dashboard-style panel kept on top wins the hit test, can cover the target, and then receives every injected click while the application looks like it is ignoring input.',
        ],
        example: { action: 'click_guard', x: 75, y: 142, handle: 1639554 },
        seeAlso: ['desktop', 'verify_input', 'computer_mouse'],
      },
      liveness: {
        summary:
          'is the frame buffer moving at all: two captures of one rectangle, a waiting period apart, with both pixel hashes, so "nothing changed" can be read as "this surface is not updating" rather than as "my click did nothing".',
        use: 'before interpreting any pixel diff, and whenever a screenshot and a screen appear to disagree. It is the check that separates a frozen desktop from an application that is ignoring input.',
        risk:
          'MOVES THE POINTER into the middle of the probe band, which is what puts the on-screen cursor inside the measured rectangle. It does not click. It writes two PNGs when a path is given.',
        required: [],
        returns:
          '{ live, reason, waitedSeconds, region, movingProbe, interactive, pixelHashFirst, pixelHashSecond, changedPixels, total, percentChanged, frame1, frame2, desktop{...} } — reason is empty when live is true.',
        cost: 'two captures and one wait: about waitSeconds plus a second, default 6.',
        gotchas: [
          'The default probe is a band just above the taskbar, where a clock repaints every second, and the pointer is parked inside it. Pass a region to watch somewhere else — a rectangle that happens to be static will report live:false while the desktop is perfectly alive.',
          'The hashes come off the pixel buffer, not the PNG encoder, so hashChanged is a statement about the screen rather than about file framing.',
          'A live frame buffer says nothing about input: it is one half of the evidence, and verify_input is the other half.',
        ],
        example: { action: 'liveness', waitSeconds: 3 },
        seeAlso: ['desktop', 'verify_input', 'computer_screen'],
      },
      point_tree: {
        summary:
          'which window owns a screen point, its top-level root, and the ancestor chain between them, plus every other visible window whose rectangle covers that point.',
        use: 'when a click at a coordinate did something unexpected: the point may belong to the target, to a window covering it, or to a browser control embedded in the target, and those are three different faults that look identical from a pixel count.',
        required: ['x', 'y'],
        returns:
          '{ x, y, hit{handle,pid,class,title,rect,visible,topmost,classIsOverlay}, root, chain[], covering[]?, coveringCount? } — chain runs from the hit window up to the root.',
        cost: 'one PowerShell spawn, read-only, under a second.',
        gotchas: [
          'classIsOverlay marks the shell surfaces that are privileged to sit on top: a dashboard panel that covers the target wins the hit test and then receives every injected click.',
          'The root is the window a click guard compares against, so root is the field that decides whether the guard would allow a click at this point.',
        ],
        example: { action: 'point_tree', x: 960, y: 671, wide: true },
        seeAlso: ['click_guard', 'desktop'],
      },
      clear_path: {
        summary:
          'what is standing between a click and its target: every visible window covering the point, with the shell overlays minimized on request and everything else reported and left alone.',
        use: 'after click_guard refuses a click and names a covering window, or when a dashboard-style overlay is known to be sitting over the target.',
        risk:
          'With act:true it MINIMIZES the covering shell overlay windows (ShowWindow SW_MINIMIZE). It never closes, terminates or resizes anything, and it never touches a window that is not a known shell overlay class.',
        required: ['x', 'y'],
        returns:
          '{ acted, cleared, dismissedCount, dismissed[], reportedNotTouchedCount, reportedNotTouched[], beforeOwner, afterOwner, reason } — dismissed is what was minimized; reportedNotTouched is what was named but not touched.',
        cost: 'one PowerShell spawn, under a second.',
        gotchas: [
          'Default is act:false, so the first call only reports. That is deliberate: an action that hides windows should be asked for twice when the caller is unsure.',
          'A window that is not a known shell overlay class is never acted on, even when it is topmost and covering the point. Hiding someone else\'s window is a decision this plugin will not make on its own, so it reports and hands the decision back.',
          'cleared is a re-measurement, not a promise: it says the window owning the point changed after the overlays were minimized.',
        ],
        example: { action: 'clear_path', x: 73, y: 79, act: true },
        seeAlso: ['click_guard', 'point_tree', 'computer_mouse'],
      },
      verify_input: {
        summary:
          'inject one click and measure whether it produced a visible change: the foreground before and after, the pixel difference over a named region, and a verdict that separates a dead desktop from a click that never arrived from a click that arrived at a control that shows nothing.',
        use: 'when a click has to be proved rather than assumed, and when a pixel diff of 0 has to be explained rather than acted on. It is the only action that answers both halves — that the frame buffer is live and that the click landed.',
        risk:
          'INJECTS ONE REAL CLICK at the given coordinates, and writes two PNGs (the before and after captures) beside the screenshot directory. It is the only computer_env action besides verify_pointer that touches the desktop, which is why it is asked for by name rather than run as part of probe.',
        required: ['x', 'y'],
        returns:
          '{ verdict, reason, desktop{...}, dpi{...}, target{x,y,button,gapMs}, cursor, owner{...}, foregroundBefore, foregroundAfter, foregroundStable, region, frame{before,after,pixelHashBefore,pixelHashAfter,hashChanged,total,changedPixels,percentChanged}, inject } — verdict is one of delivered-with-visible-change, delivered-with-no-visible-change, delivered-with-visible-change-foreground-moved, desktop-not-interactive.',
        cost: 'one PowerShell spawn with two captures and one pixel diff over the region: about a second for a window-sized region.',
        gotchas: [
          'delivered-with-no-visible-change does not mean the input channel is broken. Clicking a control in the same window that is known to change — a ribbon tab — is the control that decides between "nothing can be delivered" and "this point shows nothing".',
          'The pixel hashes come off the pixel buffer rather than the PNG encoder, so hashChanged is a statement about the screen and not about file framing.',
          'A region that is mostly static makes the percentage a small number for a real change: read changedPixels as well as the percentage.',
          'If another process is driving the same desktop, it can steal the foreground between the two captures; foregroundStable and foregroundAfter are reported so that a reading taken during a fight can be discarded rather than believed.',
        ],
        example: { action: 'verify_input', x: 73, y: 79, region: '38,44,700,700' },
        seeAlso: ['desktop', 'click_guard', 'computer_mouse'],
      },
    },
  },

  computer_screen: {
    purpose:
      'Looking at the screen without touching it: capture a region or a window as a PNG, read the pointer position, read the display geometry, and turn a capture into structure. It is the observation half of the loop the caller runs — look, decide, act, look again.',
    use: [
      'before deciding where to click, and after acting, to confirm what happened',
      'when a page or a dialog has to be read as an image rather than as text',
      'when the thing to be found is a picture rather than words: structure takes the pictures to look for and returns where they are',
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
        returns: '{ path, x, y, width, height, method, source, regionFallback, freshness, occlusion? } — the absolute path of the PNG, the screen rectangle it covers, which path produced the bytes, whether a flat window capture was re-taken from the desktop, freshness = { key, capturedAt, sha256, pixelHash, changedFromPrevious, previousCapturedAt, note, error }, and for source:"screen" an occlusion finding naming whatever now covers the middle of the rectangle.',
        cost: 'roughly 150–300 ms: one PowerShell spawn plus the encode and the file write; freshness adds one file read and one pixel hash, a few milliseconds; source:"screen" adds a window lookup and one owner check.',
        gotchas: [
          'Without a path the capture goes to a unique file under the configured screenshot directory (tmp/screens by default), so nothing is overwritten — those images are scratch and safe to delete.',
          'A window capture uses the window\'s own frame: a window partly off-screen is captured as it is, not as it looks on the desktop, and its coordinates are reported so a client-to-screen conversion can follow.',
          'The image is a real file on disk; read it as an image if the question is "what does this look like", and as OCR text if the question is "what does it say".',
          'TWO DIFFERENT PICTURES ARE AVAILABLE from one window and they are not interchangeable. source:"window" (the default for a handle) asks the window to paint itself: it shows what the window owns and NOTHING layered on top by the compositor — a transient highlight, a hover state or a floating toolbar can be absent from it. source:"screen" takes the window rectangle off the screen and DOES show those, at the cost of also showing whatever else is over that rectangle. Measured with a controlled topmost overlay over a target window: the window paint was byte-identical with and without the overlay (0 of 603644 pixels), while the screen capture differed in 41266 pixels and reported occlusion.covered = true. So when a state has to be compared (selected vs not selected), say which source you used, and prefer "screen" for overlay states.',
          'TWO CAPTURES OF THE SAME WINDOW ARE ONLY COMPARABLE IF TAKEN THE SAME WAY: compare a source:"screen" capture with another source:"screen" capture, and never with a source:"window" one. The returned method/source fields exist so that can be checked instead of assumed.',
          'A capture that succeeds does not mean the screen is still being drawn. freshness.changedFromPrevious === false means this capture is pixel-for-pixel identical to the previous capture of the SAME target — when you have just done something that should have changed the picture, that is evidence the surface STOPPED UPDATING, not evidence that your action did nothing. It is null when there is no comparable previous capture (or the pixels could not be read); never read null as "unchanged".',
          'A window capture whose PrintWindow answer is effectively one colour is re-taken from the desktop rectangle and reports regionFallback: true / method: "copyfromscreen". Chromium windows answer PrintWindow that way, so computer_locate read handle=<browser window> used to return glyph fragments; the fallback is what makes the rectangle path reachable. Pass regionFallback: false to keep the flat window capture as it came.',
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
      structure: {
        summary:
          'capture, then turn the picture into structure: regions, text, detector objects and the caller\'s own template matches, each an element with a box, a click point and an optional filter that narrows it.',
        use: 'to find something to act on when the caller does not already know a label — "where is the OK button", "what is on this dialog", "where is this icon" — and to get a click point that came from the current picture rather than a remembered coordinate. The filters are how one call answers a question instead of listing the screen.',
        required: [],
        returns:
          '{ image{path,width,height}, space{...}, elements[{id,kind,source,box,center,pointer,boxPointer,text,textScore,appearance,region,detector,inside[],nearbyText[],detail}], counts, text{lineCount,needles,kept,engine,fault}, segmentation, detection{...,labels,detected,kept}, templates[], faults[], notes[] }',
        cost: 'one capture, one OCR pass (about 0.3–3 s depending on the engine and the size) and about a second of detection when a YOLO model is installed; each template adds roughly 50–120 ms, or several times that when its scale is "auto". The filters make an answer smaller, not a call cheaper — the work is done either way. The screenshot stays on disk for the caller to look at.',
        gotchas: [
          'Elements carry both spaces deliberately: "box" and "center" are pixels of the PNG, "pointer" and "boxPointer" are what a click needs. On this machine those differ by a factor of 1.25, and using one where the other belongs is the mistake this action exists to make visible.',
          'Four kinds of element, four reliabilities: "text" comes from OCR and is the reliable channel for anything with words on it; "region" is a flat area from the segmenter and is reliable about panels and empty space, not about text; "object" is a detector box and is loose about edges; "image" is a template the caller supplied and is as good as that template — its "score" is the correlation that found it.',
          'The three filters are queries, not a smaller screen: needles keeps the text lines matching it, objects keeps detector boxes of the named COCO classes, appearance keeps segmented rectangles of the named appearance classes. Read the per-channel "kept" against its total — an empty element list from a filter that matched nothing is not the same fact as an empty channel, and the notes say which one happened.',
          '"nearbyText" on every element is the words written inside it, from everything that was READ rather than from what the filters kept: asking for one label must not remove the other labels from the icon you are looking at. It reports; it does not re-rank or reject anything.',
          'A window\'s client area usually comes back as one region with its content punched out — the region walk cannot cross a colour jump. Read "detail.excluded" to see how much of a region its rectangle actually covers.',
          'Text and regions are reported as separate elements rather than merged, and "region" links them: merging would produce one rectangle with two sources of provenance and no way to tell which set the edges. Template matches are separate in the same way, with the template name and score in "detail".',
          'A template that could not be read, or that has no contrast to correlate, is reported in "templates[].faults" against that one entry: an unusable icon in a list of five is a fact about the list, not a failed call.',
          'The detector finds COCO objects — people, laptops, phones — not interface controls. There is no "button" class, and a detector box is never on its own a reason to click. A template match is a stronger reason, and still only a reason.',
          'kind is appearance, not purpose: "text" means the rectangle is full of glyph-like edges, a control holding a label is still "text" if that is what its pixels are, and "image" means it matched a picture the caller handed in.',
        ],
        example: { action: 'structure', handle: 132456, detect: true, templates: ['tmp/icons/save.png'], needles: ['保存'], objects: ['person'] },
        seeAlso: ['screenshot', 'computer_locate', 'computer_mouse'],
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
      'Turning pixels into words and coordinates: read everything on screen with its boxes, find the line that says what you are looking for, find the picture that is what you are looking for, or go straight to clicking either. This is how a label or an icon becomes a click point without the caller knowing any coordinates in advance.',
    use: [
      'whenever the target is described by its text rather than by a coordinate',
      'whenever the target has no useful text at all: a toolbar icon, a canvas widget, a logo — that is what the picture actions are for',
      'before clicking anything whose position you would otherwise have to guess',
      'to confirm what a window says after an action, without reading the image yourself',
    ],
    avoid: [
      'do not use it as a data extractor: the recogniser is a locator, and it misreads small mixed-script text',
      'do not screen-scrape what an application can tell you directly — a browser can report its own layout, and that is exact',
      'do not reach for picture matching when the target has a label: text matching is cheaper and fails more honestly',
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
      image: {
        summary:
          'find a picture — an icon, a button, a logo, a checkbox — inside the screen, a window or a region, and return every place it matches with the screen coordinate of its centre, plus the text written on it when context is on.',
        use: 'when the target has no text worth matching: a toolbar icon, a canvas widget, a logo, or a control whose label is an image.',
        required: ['template'],
        returns:
          '{ found, matches[{ x, y, left, top, width, height, image, score, difference, scale, nearbyText[] }], best, faults, shot, marked, context, scales, elapsedMs } — x and y are the centre of the matched rectangle in screen coordinates, score is the zero-mean normalised correlation, image is the same box in the capture\'s own pixels, and nearbyText is what OCR read inside it when context is on.',
        cost:
          'one capture plus a pyramid search: roughly 50–120 ms for a full screen against a 32x32 template, and several times that when imageScale is "auto" and six sizes are tried. context:true adds one OCR pass over the same capture (about 0.3–0.7 s). One extra PNG is written unless mark is false.',
        gotchas: [
          'A miss is a score, not a verdict: read "best". Around 0.6–0.85 the shape is there but rendered differently — another display scale, another theme, a hover state; near 0.5 it is not on this screen. Lowering minScore until something matches is how a click lands on the wrong icon.',
          'The template is compared on its own pixels, so a crop of a capture at this display scale is the best template there is. A picture taken from the web, or from a 100% screen being searched at 125%, needs imageScale:"auto" and still scores lower than an exact crop.',
          'A template whose opaque pixels are nearly one flat colour is refused with a template-flat fault instead of being matched: correlation has no meaning without contrast inside the template, so a flat block is a job for region segmentation, not for this.',
          'The score is about pixels and nothing else. When it lands in the ambiguous band, context:true is the cheap second opinion: the label written inside the match is what separates the right icon from a lookalike — and it is still only evidence, so read it rather than trusting it.',
          'Identical icons give one match each, best first: choosing among them is the caller\'s decision, and click_image takes an index to name one.',
          'The marked PNG is the evidence — it has the matches outlined on the capture. Look at it before acting on a score you did not expect; a score is a number about pixels, not about intent.',
        ],
        example: { action: 'image', template: 'tmp/icons/save.png', handle: 132456 },
        seeAlso: ['click_image', 'find', 'computer_screen'],
      },
      click_image: {
        summary: 'find a picture and click it, refusing to click at all when the picture is not on screen.',
        use: 'the picture equivalent of click_text: the caller names an icon and the pointer goes to it, with no coordinate arithmetic in between.',
        risk: 'moves the pointer and clicks the real desktop; with a handle the target window is raised to the front first.',
        required: ['template'],
        returns: '{ clicked, target, at, reason?, shot, marked, best, context } — clicked:false with a reason when the picture was missing, and nothing was clicked.',
        cost: 'one capture, one search, then a guarded click: about a second, plus whatever the click itself triggers; context:true adds one OCR pass over the same capture.',
        gotchas: [
          'It refuses rather than guessing: no fallback to the nearest match, no click through a covering window. A wrong click in an unknown application is worse than no click.',
          'The click lands on the centre of the matched rectangle, so crop the template to the thing you want hit. A template with generous margins around the icon still hits the icon only because the icon is centred in it.',
          'A score above the floor is not proof of identity: a differently-themed or differently-scaled lookalike can score in the 0.85–0.95 band. When the click does not do what you expected, read the score, the nearbyText if it was asked for, and the marked capture before trying again.',
        ],
        example: { action: 'click_image', template: 'tmp/icons/save.png', handle: 132456 },
        seeAlso: ['image', 'computer_mouse', 'click_text'],
      },
    },
  },

  computer_ocr_read: {
    purpose:
      'The recogniser pointed at a file instead of at the screen: read the text off an image that is already on disk — a saved screenshot, a crop, a picture from anywhere — with every line in that image\'s own pixels. Nothing here touches the desktop.',
    use: [
      'when the picture is on disk rather than on screen: a saved screenshot, a crop, an image handed in by something other than this machine\'s display',
      'to read a region of a capture at its best: cropping first is how small, mixed-script text becomes legible, and the crop is done here rather than left to a recogniser that would read the whole file',
      'to check a capture the caller is about to act on, before it acts',
    ],
    avoid: [
      'do not use it to find something to CLICK: a file carries no record of where it was on the desktop, so its coordinates are image coordinates and clicking them would be a guess — computer_locate captures and answers in screen coordinates',
      'do not use it as a document reader: it returns boxes and text, not layout, tables or reading order',
    ],
    needs: ['Windows PowerShell 5.1; the shared offline engine when it is installed, Windows\' own recogniser otherwise'],
    next: ['computer_locate {action:"read"} for the same text in screen coordinates'],
    actions: {
      read: {
        summary: 'read every line of text off an image file, each with its box in that image\'s own pixels, and return the joined text.',
        use: 'to read a saved screenshot, a crop, or any picture that is already on disk — including one this plugin captured a moment ago.',
        required: ['image'],
        returns:
          '{ image, crop, region, origin, width, height, engine, language, lineCount, dropped, elapsedMs, lines[{ text, score, x, y, width, height, box }], text, fault, note } — width and height describe the caller\'s image, crop is the file that was actually recognised (null when none was cut), and every coordinate is in the caller image\'s own pixels, never screen coordinates.',
        cost:
          'one recognition: roughly 0.3–0.7 s for a full screen once the shared engine is warm, about a second more when the Windows recogniser answers instead. A region adds one PNG decode, one crop and one small file write.',
        gotchas: [
          'These are IMAGE coordinates, not screen coordinates: the file does not record which part of the desktop it came from, and the plugin will not invent an origin. To act on what was read, use computer_locate (which captures and answers in screen space) or convert with the origin computer_screen {action:"screenshot"} reported for that capture.',
          'score is null whenever the Windows recogniser answered, because it reports no confidence at all. A reading whose "fault" is set came from that weaker recogniser, and small mixed-script text is exactly what it misreads — the text is a locator and a hint, not ground truth.',
          'region is honoured by cropping the PNG with this plugin\'s own codec, so a non-PNG input is refused rather than quietly read whole. That is deliberate: the shared engine has no crop of its own, and reading the whole file would answer a different question than the one asked.',
          'The crop really is a new file, left on disk and named in "crop" — it is exactly what was recognised, so a surprising reading can be looked at instead of guessed about.',
          'The shared engine reads the file it is given and ignores any scale: giving a bigger image is the only way to help it, which is what a tight region does.',
        ],
        example: { action: 'read', image: 'tmp/screens/dialog.png', region: '0,120,600,80' },
        seeAlso: ['computer_locate', 'computer_screen'],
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
    needs: [
      'Windows PowerShell 5.1; the virtual HID client only for the device transports (SendInput works without it); the OCR capability Windows ships only for scroll_to with a needle',
    ],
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
          'gapMs defaults to 60: the press and the release go out as two separate input calls so a control that hit-tests on the release sees both. Pass -1 for the one-batch form, which is measured rather than assumed — on NX both forms land.',
          'A click that reports success has still only been \'\'sent\'\'. To learn whether it produced a visible change, follow it with computer_env {action:"verify_input"} — that is the action that separates a dead desktop from a click that arrived at a control showing nothing.',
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
      drag: {
        summary: 'press at one point, travel to another in segments, release — and prove with a pixel comparison whether the picture moved.',
        use: 'for anything that is a gesture rather than a click: dragging an under-constrained sketch entity, moving a slider, rubber-band selecting, reordering a list row, resizing a pane.',
        risk: 'a real press held down across several moves and then released: the button is down for the whole gesture, so whatever is under the pointer is being manipulated and a wrong start point manipulates the wrong thing.',
        required: ['x/y (or toClient with handle)', 'region 或 handle'],
        returns:
          '{ ok, failureCode, inputArrived, waypointsArrived, button, from, to, target, transport, segments, segMs, holdMs, released, endedAt, path, evidence, pointer } — path holds every waypoint with its requested AND observed position, inputArrived/waypointsArrived say whether the pointer actually reached every waypoint, evidence holds the before/after capture paths plus changedPixels/totalPixels/percentChanged, and failureCode is null only when the gesture ran and the compared picture actually changed.',
        cost: 'one window lookup, a raise, a foreground read, an owner read, a pointer read, the gesture itself (about 20 segments at 12 ms plus the 60 ms hold), then two captures and one PNG diff: roughly 1–3 s end to end.',
        gotchas: [
          'ok:false with failureCode NOTHING_CHANGED means the press, the travel and the release all executed and the compared area did not change by a single pixel. THAT IS NOT THE SAME AS "the application ignored it", and the two cannot be told apart from this reading alone: (a) the application may have handled it as something else, or not accepted synthetic input; (b) the application may have handled it normally and simply had nothing visible to change in that area. Check inputArrived first — when it is true with waypointsArrived n/n, the pointer demonstrably reached every waypoint, so the input layer is not the problem. To separate (a) from (b), run the same drag against a target known to respond visibly to a drag. Measured on a plain GDI host whose block follows the pointer: the same call returns ok:true, and the receiving side logs LBUTTONDOWN -> 12 MOUSEMOVE with asyncLeft=true -> LBUTTONUP with the block moving 60,60 to 360,260. Measured on a real NX canvas: inputArrived true, 16/16 waypoints, 0 of 840000 pixels changed.',
          'The other failure codes name a distinct refusal and are returned rather than thrown: FOREGROUND_NOT_TARGET (another window held the front, so the press would have hit it), POINT_NOT_OWNED (the start point belongs to a different window — something is covering the target), DESTINATION_OUTSIDE_WINDOW (the release would have landed outside the named window), POINTER_NOT_ARRIVED (a transport could not reach a waypoint mid-gesture), WINDOW_NOT_FOUND, UNKNOWN_BUTTON, MISSING_ARGS.',
          'The button is released even when the gesture fails part-way, and "released" says so. A device left with a button down would turn every later action into a selection gesture.',
          'segments are not decoration: an application that tracks a drag reads the path. A press and a release at two points with nothing in between is a stray click to most of them, which is why one-batch "move then release" is not offered.',
          'Measured on this machine: with the SendInput transport the button goes down and the segments arrive, and the receiving side sees the left button held (GetAsyncKeyState reports it down at every move), but the virtual HID device is the only transport whose input cannot be told apart from a real mouse. If a target ignores a drag that reports ok:true, run computer_env {action:"transports"} before concluding the coordinates are wrong.',
          'evidence compares only the region (or window) you named. An unchanged count over a region that does not contain the dragged entity proves nothing — point it at the entity.',
        ],
        example: { action: 'drag', from: { x: 700, y: 800 }, x: 560, y: 1010, handle: 1639554, steps: 20, stepMs: 12, region: '38,22,1843,1038' },
        seeAlso: ['click', 'click_client', 'computer_env', 'computer_locate'],
      },
      scroll: {
        summary: 'scroll the window under the pointer by a number of notches.',
        use: 'to reach content that is off-screen, or to prove that a panel actually scrolls.',
        risk: 'scrolls whatever is under the pointer: the pointer is moved to the given position first when one is supplied.',
        required: ['notches'],
        returns: '{ notches, at, transport } — positive notches scroll away from the user, which walks toward the beginning of a document or the top of a list; negative walks toward the end.',
        cost: 'one device write, tens of milliseconds; no capture.',
        gotchas: [
          'The sign convention is the one the device declares: positive is away from the user, which is the same in both transports.',
          'Without a target position the scroll lands wherever the pointer happens to be, which may be a different window from the one you meant.',
          'One notch is not one row. The whole count goes out as a single wheel notification whose delta is notches × 120, and the application decides how far that scrolls — measured on this machine, one notch moved a sidebar list about four rows, and ten notches landed where eighty did. Scroll in ones when the distance matters, and confirm each one with a capture.',
          'The action reports the transport and nothing about the result: a scroll that moved nothing looks exactly like one that worked. Use scroll_to when the point is to arrive somewhere.',
        ],
        example: { action: 'scroll', notches: -3, at: { x: 640, y: 500 } },
        seeAlso: ['scroll_to', 'click', 'computer_locate'],
      },
      scroll_to: {
        summary: 'scroll a watched rectangle one step at a time until a label or a picture appears in it, or until it stops changing.',
        use: 'to reach something in a long list that has to be scrolled to, when the target is a label or an icon rather than a coordinate — the scrolling counterpart of computer_locate find and image.',
        risk: 'scrolls the real desktop and reads it with OCR; the pointer is parked in the middle of the watched rectangle first, because a wheel goes to whatever is under it.',
        required: ['region 或 handle', 'needle 或 template'],
        returns:
          '{ found, hit, matches, stopped, steps, notchesSent, step, at, frame, marked, trail, elapsedMs } — hit carries channel:"text"|"image" and the screen centre of the match, stopped is "found" | "no-change" | "max-steps", and trail records every step\'s capture path and changed-pixel count.',
        cost: 'one capture plus one recognition per step, roughly 0.5–2 s each, plus one wheel notification; the 12-step default is therefore ten to twenty seconds of real time.',
        gotchas: [
          'It never clicks. What comes back is a coordinate with the evidence behind it; computer_mouse {action:"click"} does the clicking, guards included.',
          'A needle is a substring of a recognised line unless exact:true, which requires the whole line to equal it — after lower-casing and dropping the spaces a recogniser inserts between CJK glyphs. That is the difference between a row reading exactly xl-example and a row reading 插件滚动查找 xl-example, and it is what to reach for when a phrase appears inside several rows.',
          'stopped:"no-change" is the end of the list — and also the signature of a wheel that is not reaching the container at all. Check at, and check that the pointer sits on the scrollable part rather than on a fixed header inside the same rectangle.',
          'The end test is pixels, not text: two frames whose changed-pixel count is at or below noChangePixels count as one picture. A blinking caret or an animation inside the rectangle keeps the count up, so raise noChangePixels for such a region.',
          'A miss is not proof of absence. The installed recogniser can fail on a whole frame that is perfectly legible: measured on this machine, a sidebar frame of four rows came back as "切 / o / o / y!qnd-aibue / Srsae" from the bundled engine while the recogniser Windows ships read all four — including the row being searched for — from the same pixels. When a needle that is certainly on screen is missed, retry the same call with engine:"winrt" before believing the target is absent. A template scores in the 0.6–0.85 band when it is drawn at another scale; crop it from this same screen.',
          'Both channels can hit in one frame; a text hit wins and the choice is stated in hit.channel rather than left implicit.',
        ],
        example: { action: 'scroll_to', region: '0,330,440,266', needle: 'xl-example', step: -1, maxSteps: 12 },
        seeAlso: ['scroll', 'computer_locate', 'click'],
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

  computer_tray: {
    purpose:
      'The notification area as a person uses it: find a tray icon by looking at it, right-click it, read the menu that opens, and choose an item. The accessibility route is empty — the icons sit behind the hidden-icons chevron, that flyout has no discoverable children, and a tray icon carries no text of its own.',
    use: [
      'when a command or a state lives only on an application\'s tray icon: quit an app whose window will not close, open a background agent, read what a resident tool is offering',
      'to find out what is actually in the tray when an application has no visible window',
    ],
    avoid: [
      'do not use it as a general way to click things: a tray menu is modal while it is open and belongs to another application, so the blast radius of a wrong item is that application\'s own menu of commands',
      'do not open a menu just to look if the caller already knows the item — invoke does both in one step and verifies that the menu went away',
    ],
    needs: ['Windows PowerShell 5.1 and the shell\'s taskbar; nothing to install'],
    next: ['computer_screen {action:"screenshot"} to look at the tray yourself', 'computer_guide {action:"tool", tool:"computer_tray"} for the measured limits'],
    actions: {
      area: {
        summary: 'the taskbar, the notification area, the chevron that unfolds the hidden icons and whether that flyout is open, with the coordinate space it was measured in.',
        use: 'first, to learn where the tray is and whether the icon you want is already on the bar or folded away.',
        required: [],
        returns:
          '{ ok, physical, awareness, screen, taskbar, notifyArea, chevron{rect,point}, pinned, pager, overflow{rect,open}, overflowOpen, popup, autoHide, warnings } — rectangles and points are in the pointer space the helper was pinned to.',
        cost: 'one PowerShell spawn, tens of milliseconds; nothing is clicked.',
        gotchas: [
          'The geometry comes from the shell\'s own windows (`Shell_TrayWnd`, `TrayNotifyWnd`, `NotifyIconOverflowWindow`) and the chevron from the class of its child button. That is geometry, not identity: it says where to look, never which icon is which.',
          '`physical: false` means the helper could not be pinned to per-monitor awareness, and then its rectangles are the scaled desktop while its captures are physical pixels — every coordinate in this tool means something else, and the actions here say so rather than guess.',
          '`overflow.open` decides the next step: when it is false, the hidden icons are not on screen at all and `icons` has to unfold them before anything can be found.',
        ],
        example: { action: 'area' },
        seeAlso: ['icons', 'dismiss'],
      },
      icons: {
        summary: 'inventory the tray\'s icons and say what each one is, naming them by their tooltip and, where there is no tooltip, by the menu they open.',
        use: 'to find an icon whose name you know but whose position you do not, or to see what is in the tray at all.',
        required: [],
        returns:
          '{ found, matches[], searched[{scope,region,shot,blobs,backdrop,candidates,icons[{id,name,point,box,tipText,menuItems,menuText}],hovers,menus,notes,growth}], revealed, layout, pointerRestored, elapsedMs, notes[] }',
        cost: 'about 1 s per icon hovered, 2–3 s per menu read, and one extra confirmation capture per hover: a named search that has to open menus for the unnamed icons covered the bar and the flyout in 75–110 s across eight candidates when this was measured. `scope:"overflow"` (when the icon is known to be hidden), `names:"tooltip"` and `hover:false` are what make it cheap.',
        risk:
          'MOVES THE REAL POINTER over every candidate and, unless names is "tooltip", right-clicks icons and opens their menus — each of which is dismissed with Escape. It also may unfold the hidden-icons flyout and leaves it unfolded.',
        gotchas: [
          'A tray icon is found by pixels, not by asking Windows: the flyout\'s icons are unlabelled drawings, so each candidate is hovered until a tooltip appears. Icons on the bar itself are found the same way.',
          'Two naming channels, because one is not enough: measured on this machine, half the icons in the flyout have no tooltip at all — including DeepSeek Harness\'s own — and the only thing that names them is the menu they open. A match on `name` is therefore checked against the tooltip *and* against the menu text.',
          'The hidden-icons flyout is light-dismiss: anything that takes activation takes it down, including the Escape that closes a menu read. The search re-reads the shell state and unfolds it again rather than trusting a reading taken earlier.',
          'Opening a flyout is a real click with a real side effect. It is left open when the search needed it, so that a following `menu` or `invoke` can reach the icons; `dismiss` folds it away again.',
          '`name` is matched as a case- and space-insensitive substring of the tooltip or of the whole joined menu text, because there is no reliable way to extract an application\'s name from an arbitrary menu.',
        ],
        example: { action: 'icons', name: 'DeepSeek' },
        seeAlso: ['area', 'menu', 'invoke', 'dismiss'],
      },
      menu: {
        summary: 'right-click a tray icon and read the menu it opens: every item with the point to click it.',
        use: 'when the caller needs to know what an icon offers before choosing, or wants to decide from the items themselves.',
        required: [],
        returns:
          '{ target, opened, box, boxSource, items[{text,x,y,left,top,width,height}], itemCount, popup, shot, before, after, reason?, notes[] } — item coordinates are screen coordinates, ready to click.',
        cost: 'two captures of a 1120x900 region, one right-click, one settle, one recognition: 2–4 s.',
        risk:
          'REAL RIGHT-CLICK on the icon, and the menu it leaves open is modal to that application: it stays open when this returns. Press Escape, call a menu item, or use `dismiss`.',
        gotchas: [
          'The menu is measured, not assumed: the region is captured before and after the right-click, and the block that appeared is the menu. That is the only channel that works — measured here, an Electron application\'s tray menu is not a Win32 `#32768` menu at all but a `Chrome_WidgetWin_1` window, so window class enumeration can never find it.',
          'The tooltip of the previous hover is allowed to fade before the baseline is captured. Without that, the difference is one tooltip subtracted from another and the menu box comes back as its wreckage.',
          '`boxSource` says where the rectangle came from: `diff` (a block appeared on screen, the normal case) or `popup-window` (nothing appeared to change but a Win32 menu window exists). A classic Win32 tray menu is found either way; an application-drawn one only by `diff`.',
          'An item\'s box is a line of text, not the whole menu row: clicking its centre is right, but a row is taller than its text and the text is what was measured.',
        ],
        example: { action: 'menu', name: 'DeepSeek' },
        seeAlso: ['icons', 'invoke', 'dismiss'],
      },
      invoke: {
        summary: 'right-click a tray icon and choose one of its menu items, answering the confirmation the application may open, and refusing when the item is not on the menu.',
        use: 'the point of the tool: quit an application from its tray, open a background agent, or run the one command an icon offers.',
        required: ['item'],
        returns:
          '{ clicked, item{text,x,y}, at, chosenFrom, menuClosed, menuClosedBy, menuDifference, confirmation{appeared,clicked,window,button,lines,verified,reason?}, menu{items}, candidates[]?, dismissed?, reason? }',
        cost: 'a menu read plus one click, one verification capture and — when the command asks a question — a window wait of up to 4 s, a window capture and a second guarded click: 3–9 s.',
        risk:
          'A REAL CLICK on a menu item of another application, which runs that command, and then a real click on the affirmative button of the dialog it opens. Those are the application\'s own commands and some of them quit it, disconnect it, or change its mode.',
        gotchas: [
          'Choosing an item often does NOT do the thing — it asks. Measured here, `退出 DeepSeek Harness` opens a modal reading `退出 DeepSeek Harness?` with the buttons `退出` and `取消`, so a flow that stopped at the menu item never quit anything and parked a dialog in front of the user. This action therefore takes the window listing before the menu opens and answers a window that was not there before.',
          'The dialog\'s affirmative button can carry the same word as the menu item (`退出` both times here), so the button is not found by text alone: the search is confined to the dialog\'s own capture, cancel words are excluded, and the LOWEST matching line wins because a dialog\'s buttons sit below its question.',
          'A window that merely appeared is not necessarily a dialog: it also has to be smaller than 70% of the screen in both directions. That is what keeps "the application opened its settings window" from being answered with a click.',
          'When the dialog cannot be identified the action presses Escape and says so, rather than clicking something plausible: a wrong button here either cancels the command silently or does something irreversible.',
          'Declining is possible: confirm:false leaves a dialog open, which is only ever right when the caller intends to answer it itself.',
        ],
        example: { action: 'invoke', name: 'DeepSeek', item: '退出 DeepSeek Harness' },
        seeAlso: ['icons', 'menu', 'dismiss'],
      },
      dismiss: {
        summary: 'press Escape and fold the hidden-icons flyout away again, then report which of the two actually went away.',
        use: 'to leave the tray as it was found after reading a menu or inventorying the hidden icons.',
        required: [],
        returns:
          '{ steps[], win32PopupBefore, win32PopupAfter, overflowOpenBefore, overflowOpenAfter, closed, menuNote, warnings[] }',
        cost: 'one or two keystrokes, a chevron click when the flyout is open, and two shell readings: under a second when nothing is open.',
        risk: 'sends a real Escape to whatever has the focus, and clicks the chevron when the flyout is open.',
        gotchas: [
          'Escape goes to the focused window, not to a menu: with no menu open it reaches the application underneath. That is the price of a key that cannot be aimed, and it is why this is an explicit action rather than something done silently at the end of another one.',
          '`win32Popup*` only ever describes `#32768` menus. An application that draws its own menu — DeepSeek Harness does — leaves those fields `null` whether the menu is open or closed, and `menuNote` says so instead of implying a verdict.',
          'The flyout is the part that can be verified, because the shell reports whether its window is visible; that is what `closed` is based on.',
        ],
        example: { action: 'dismiss' },
        seeAlso: ['icons', 'menu'],
      },
    },
  },

  computer_script: {
    purpose:
      'The library of scenarios, and the thing that runs them. A sequence of steps that took several tries to get right is written down once as an ordinary ES module and run again by name — with every tool reachable from inside it and every call it makes recorded afterwards. The plugin still ships no routines of its own: this is where the caller\'s routines go.',
    use: [
      'when a job has been worked out step by step and will be needed again — "find the window, click the icon, wait for the dialog, confirm"',
      'when the caller wants to try a sequence before committing it: `run` accepts source directly, so a script can be run once and saved only if it worked',
      'before writing one: `guide` is the authoring reference — the file shape, the whole API, the limits, and a worked example',
    ],
    avoid: [
      'do not wrap a single action in a script: click_text is already one call, and a name to remember is not an improvement',
      'do not put a script in the library that only works from one working directory or with one template path that nothing else knows about',
      'do not run a script you have not read: `read` returns the source without executing it, and nothing here is sandboxed',
    ],
    needs: ['Windows PowerShell 5.1 for the actions a script calls; nothing to install'],
    next: ['computer_script {action:"guide"} before writing one', 'computer_script {action:"read"} before running one you did not write'],
    actions: {
      list: {
        summary: 'what scripts the library holds, with each one\'s description and whether it has been edited since it was saved.',
        use: 'first, to see whether the scenario you are about to write already exists.',
        required: [],
        returns: '{ dir, exists, count, scripts[{ name, path, bytes, modified, description, args, indexed, stale, savedAt }] }',
        cost: 'one directory listing and one small JSON read: milliseconds, and nothing is executed.',
        gotchas: [
          'Listing never imports a script, which is why the description comes from the library index rather than from the module. A script saved by hand — or edited after being saved — shows `stale:true` and its description may no longer be true. `read` the source before trusting it.',
          'A directory with no scripts in it is reported as `exists:false` rather than as an error: the library is created by the first `save`.',
        ],
        example: { action: 'list' },
        seeAlso: ['read', 'run', 'guide'],
      },
      read: {
        summary: 'one script\'s source, without running it, plus the metadata block parsed out of the text.',
        use: 'before running a script you did not write, and when you want to copy the shape of one that already works.',
        required: ['name'],
        returns: '{ name, path, source, bytes, modified, meta } — the whole file, verbatim.',
        cost: 'one file read: milliseconds, and nothing is executed.',
        gotchas: [
          'The source comes from the file directly; `meta` is scraped from the text with a pattern rather than by importing the module, because importing runs it. A computed meta expression therefore comes back as null — the source is still there.',
          'A script name is one path segment. To read one from somewhere else, pass `dir`.',
        ],
        example: { action: 'read', name: 'save-my-work' },
        seeAlso: ['list', 'run'],
      },
      save: {
        summary: 'write a script into the library, or replace the one with that name.',
        use: 'once a sequence has been run successfully as source and is worth keeping.',
        required: ['name', 'source'],
        returns: '{ name, path, bytes, modified, created, meta }',
        cost: 'one file write and one small JSON update: milliseconds.',
        risk: 'writes a file that later runs with this process\'s privileges; replacing an existing name overwrites it.',
        gotchas: [
          'The source must `export default` an async function; anything else is refused before a file is written, because the runtime has nothing to call otherwise.',
          'A name is one path segment — letters, digits, dot, dash, underscore — and that is what keeps `run` from being a general "execute this path" action.',
          'The description kept for `list` is what you pass here, or the module\'s own `meta`; it is documentation, never a check.',
        ],
        example: { action: 'save', name: 'save-my-work', source: 'export default async ({ log }) => log("hi")', description: '最小示例' },
        seeAlso: ['run', 'list', 'guide'],
      },
      run: {
        summary: 'run a script from the library by name, or run source handed in directly, and return the record of what it did.',
        use: 'the whole point: a scenario that is known to work, run again in one call — or a draft run before it is saved.',
        required: [],
        returns: '{ ok, script{name,path,inline,meta}, args, cwd, steps[{n,tool,action,args,ms,ok,result|error}], stepCount, logs[], returned, limits, error{kind,message,stack}, elapsedMs }',
        cost: 'whatever the script does — the same actions, the same PowerShell spawns and the same captures, plus milliseconds of bookkeeping. `timeoutMs` and `maxSteps` bound it.',
        risk: 'runs code in this process with this process\'s privileges: it can act on the real desktop, read files, and spawn processes. Read it first.',
        gotchas: [
          'A failing script does not throw the record away: `ok:false` still carries the step log, so the question "how far did it get" has an answer. The failed call is the last entry in `steps`.',
          'The deadline is checked at each call, so a script that only uses the API stops at the next boundary; a script that spins in a loop of its own cannot be interrupted at all. Nothing here can stop arbitrary JavaScript once it is running.',
          'A script cannot call computer_script: a script running scripts would spend someone else\'s budget and deadline.',
          '`returned` is the script\'s own value, bounded and made JSON-safe. `ok:true` means the script ran to the end — not that the desktop did what it wanted; that has to be read out of the steps.',
          'Source handed to `run` is written to a dot-prefixed file inside the library, imported, and deleted afterwards. An edited script is re-imported (the module cache is keyed on the file\'s timestamp), so fixing a bug and re-running runs the fix.',
        ],
        example: { action: 'run', name: 'save-my-work', args: { window: '记事本' } },
        seeAlso: ['list', 'read', 'guide'],
      },
      guide: {
        summary: 'the authoring reference: the file shape, the whole API a script is handed, the limits, the rules, and a worked example.',
        use: 'before writing a script, and again when one fails in a way that looks like a misuse of the interface.',
        required: [],
        returns: '{ text, dir, count } — markdown, with the API table built from the live tools so it cannot describe an action that does not exist.',
        cost: 'free: it reads the registry, the live schemas and the library listing, and executes nothing.',
        gotchas: [
          'The API table is generated from the registered tools, so every action a script can reach is listed there — but the plugin\'s own per-action pitfalls in computer_guide {action:"tool"} are still where the hazards live.',
          'Nothing is sandboxed, and the guide says so rather than implying otherwise: a script can import anything, read anything and spawn anything the plugin process can.',
        ],
        example: { action: 'guide' },
        seeAlso: ['save', 'run', 'list'],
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

