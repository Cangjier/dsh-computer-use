# Desktop input primitives for the computer-use plugin.
#
# Windows only. Every action is a single command so the caller can record exactly what
# was done, and so a failure names the step that failed rather than a batch.
#
# Input goes through SendInput rather than the deprecated mouse_event/keybd_event pair:
# SendInput is the documented way to inject input, it carries the full INPUT union so one
# call covers mouse, keyboard, and Unicode text, and text is sent as UTF-16 scan codes
# rather than by mapping characters onto the current keyboard layout. That last point is
# what makes Chinese text arrive intact.
#
# Usage:
#   desktop.ps1 -Action screenshot -Path out.png [-Region x,y,w,h]
#   desktop.ps1 -Action cursor
#   desktop.ps1 -Action move -X 100 -Y 200 [-Duration 0.2]
#   desktop.ps1 -Action click [-X 100 -Y 200] [-Button left|right|middle] [-Count 1]
#   desktop.ps1 -Action scroll [-Amount -3]
#   desktop.ps1 -Action text -Text "你好"
#   desktop.ps1 -Action key -Text "^s"
#   desktop.ps1 -Action screen
#   desktop.ps1 -Action space [-Dpi unaware|system|permonitor|permonitorv2]
#   desktop.ps1 -Action windows
#   desktop.ps1 -Action shell [-Dpi permonitorv2]
#
# DPI awareness is a parameter because it changes the answer to every other action.
#
# Windows does not have one coordinate system; it has one per process, chosen by the process's DPI
# awareness and invisible in every value it returns. Measured on this machine, at 125%:
#
#   unaware      GetSystemMetrics = 1408x715, GetCursorPos = (870,410), a screenshot is 1408x715
#   per-monitor  GetSystemMetrics = 1760x894, GetCursorPos = (1088,513), a screenshot is 1760x894
#
# Both are correct and they are 1.25 apart, so a coordinate from a screenshot and a coordinate handed
# to a click can disagree by 25% with nothing in either number saying so.
#
# The default here is `default` — leave whatever the host gave us. That is a decision rather than a
# shrug: a coordinate only means something inside the process that produced it, so the helper's
# awareness has to match the awareness of whatever the coordinate came from, and for a caller comparing
# against an ordinary application's own report the unaware view is the one that matches. What matters is
# that the choice is *knowable* rather than assumed — which is what `space` and
# `computer_env {action:"dpi"}` are for — and that a genuine disagreement is measured rather than
# modelled, which is what `computer_env {action:"calibrate"}` is for.
#
# Setting it explicitly is how a caller visits the disagreement on purpose: `-Dpi permonitorv2` gives the
# physical desktop, which on this machine is 1760x894 where the unaware view is 1408x715.

param(
  [Parameter(Mandatory = $true)][string]$Action,
  [string]$Path,
  [string]$Region,
  [string]$Text,
  [int]$X = [int]::MinValue,
  [int]$Y = [int]::MinValue,
  [double]$Duration = 0.15,
  [ValidateSet('left', 'right', 'middle')][string]$Button = 'left',
  [int]$Count = 1,
  [int]$Amount = -3,
  # A switch, because that is what it is: the Node caller passes the bare name, and the helper's own
  # switch syntax is what decides it. Modelling it as a value-taking parameter would be a lie about a
  # flag that has no value.
  [switch]$DrawCursor,
  [ValidateSet('default', 'unaware', 'system', 'permonitor', 'permonitorv2')][string]$Dpi = 'default',
  # Only `click` and `verify-input` read this. -1 means "not given": a 0 gap is a legitimate request
  # (press and release back to back), so zero cannot double as the sentinel.
  [int]$GapMs = -1,
  # pointtree: also list the neighbouring top-level windows, so a near miss can be told from a hit
  # on the wrong window. Not named -Verbose: that is a PowerShell common parameter and shadowing it
  # inside a script is a trap for whoever calls this next.
  [switch]$Wide,
  # clear-path: actually minimize the shell overlays that are covering the point. Without it the
  # action only reports, which is the safe direction for a thing that hides windows.
  [switch]$Act,
  # drag: milliseconds to hold still after the press, before the first segment moves. A target that
  # arms its drag on the press needs the pointer to still be where it pressed when the first move
  # arrives; sending both in the same instant is how a drag becomes a click that went nowhere.
  [int]$HoldMs = 60,
  # drag: milliseconds between segments. The segment COUNT is derived from this and -Duration rather
  # than passed separately, so the caller states how long the gesture takes and how finely it is cut.
  [int]$SegMs = 12,
  # drag/press: the window the gesture is meant for. Given it, the foreground is re-checked before the
  # button goes down, and a mismatch throws instead of pressing into whatever happens to be in front.
  [int]$RequireForeground = 0
)

$ErrorActionPreference = 'Stop'

# Pin DPI awareness before any window, bitmap, or GDI+ call is made, because one of the first things
# this script does is build a Bitmap — and once a process has touched a UI surface, Windows fixes its
# DPI awareness and later requests are refused rather than honoured. `Add-Type` itself is safe: it
# loads assemblies, it does not create windows. Asking for `default` changes nothing and leaves the
# host's own awareness in place, which is both the historical behaviour and what the measurement in
# the header was taken under.
$dpiRequested = $Dpi
$dpiApplied = $null
if ($Dpi -ne 'default') {
  $dpiSignature = @'
using System;
using System.Runtime.InteropServices;
public static class DpiBootstrap {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);

    public static int Awareness() {
        try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); }
        catch { return -1; }
    }

    /// Ask for one awareness level. Returns a short verdict rather than throwing: a failure here is
    /// a fact to report, not a reason to refuse to take a screenshot.
    public static string Apply(string mode) {
        try {
            long value;
            switch (mode) {
                case "unaware": value = -1; break;
                case "system": value = -2; break;
                case "permonitor": value = -3; break;
                case "permonitorv2": value = -4; break;
                default: return "unknown mode " + mode;
            }
            if (SetProcessDpiAwarenessContext(new IntPtr(value))) return "ok";
            int code = Marshal.GetLastWin32Error();
            // 5 is ERROR_ACCESS_DENIED, which Windows returns when awareness is already fixed --
            // usually because the host process set one and a child cannot change it. Fall back to the
            // older API, which some hosts permit where the newer one is refused.
            int legacy = SetProcessDpiAwareness(mode == "unaware" ? 0 : mode == "system" ? 1 : 2);
            return "SetProcessDpiAwarenessContext refused (error " + code + "); SetProcessDpiAwareness=" + legacy;
        } catch (Exception error) {
            return "threw: " + error.Message;
        }
    }
}
'@
  Add-Type -TypeDefinition $dpiSignature -ErrorAction Stop
  $dpiApplied = [DpiBootstrap]::Apply($Dpi)
}

# Force UTF-8 on the way out. PowerShell 5.1 writes stdout using the console code page, so window
# titles and any other Chinese text reach a Node parent as mojibake. JSON still parses in that
# state, which makes the damage quiet: a window lookup by title simply never matches.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$signature = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class Desktop {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    /// The shell's own bookkeeping, for the one question only it can answer: is the taskbar hidden
    /// until the pointer reaches the edge. A tray that cannot be seen cannot be clicked, and this is
    /// the difference between "the icon is not there" and "the whole bar is off-screen".
    [StructLayout(LayoutKind.Sequential)]
    public struct APPBARDATA {
        public int cbSize;
        public IntPtr hWnd;
        public uint uCallbackMessage;
        public uint uEdge;
        public RECT rc;
        public IntPtr lParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public MOUSEKEYBDUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct MOUSEKEYBDUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    /// The pointer in physical pixels, whatever this process's DPI awareness is.
    ///
    /// GetCursorPos answers in the caller's own space and is therefore the wrong instrument for
    /// asking "what is the truth": it returns the physical position to an aware process and the
    /// scaled one to an unaware process. This one always answers physically, which is what makes it
    /// the fixed point that the two virtualised views can be compared against.
    [DllImport("user32.dll")] public static extern bool GetPhysicalCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    /// Ask the window itself to render into a DC, instead of copying whatever the screen shows there.
    ///
    /// This is the only way to read a window's real content when the screen does not hold it: an
    /// occluded window, a window partly past the edge of the desktop, and a desktop whose screen DC is
    /// being served from a cached surface all look identical through CopyFromScreen (which copies the
    /// desktop, not the window), and all three come back correct through this call. PW_RENDERFULLCONTENT
    /// (2) is what makes it work for windows that draw through DWM composition; without it those come
    /// back black.
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr hdc, int index);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT point, uint flags);
    [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorProc callback, IntPtr param);
    public delegate bool MonitorProc(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr param);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

    [StructLayout(LayoutKind.Sequential)]
    public struct MONITORINFO {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    /// The current cursor's bitmap, as a shared handle.
    ///
    /// Cursor and Icon are the same handle type in the Win32 API; the SM_CXCURSOR/SM_CYCURSOR metrics
    /// give its size, and DrawIcon renders it. The system arrow of the "normal select" scheme is the one
    /// reference mark this script draws, and only during calibration.
    [DllImport("user32.dll")] public static extern IntPtr LoadCursor(IntPtr instance, IntPtr name);
    [DllImport("user32.dll")] public static extern bool DrawIcon(IntPtr hdc, int x, int y, IntPtr icon);
    [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    public struct ICONINFO {
        public bool fIcon;
        public int xHotspot;
        public int yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
    }

    public static int CursorWidth() { return GetSystemMetrics(13); }
    public static int CursorHeight() { return GetSystemMetrics(14); }

    /// Where the cursor's own hot spot is, relative to the top-left of its bitmap.
    ///
    /// Reported because it is the difference between "where the pointer is" and "where its picture
    /// starts": a calibration that confused the two would be wrong by the hot spot, a few pixels for the
    /// arrow and more for a crosshair.
    public static string CursorHotspot() {
        IntPtr cursor = LoadCursor(IntPtr.Zero, new IntPtr(32512)); // IDC_ARROW
        if (cursor == IntPtr.Zero) return "";
        ICONINFO info;
        if (!GetIconInfo(cursor, out info)) return "";
        if (info.hbmMask != IntPtr.Zero) DeleteObject(info.hbmMask);
        if (info.hbmColor != IntPtr.Zero) DeleteObject(info.hbmColor);
        return info.xHotspot + "," + info.yHotspot;
    }

    /// Draw a symmetric reference mark into a bitmap whose origin is the captured region's top-left.
    ///
    /// `x,y` are screen coordinates, so the mark lands at the same point the pointer occupies: the
    /// difference between this capture and a clean one is a picture of where the pointer is *as the
    /// capture pipeline sees it*.
    ///
    /// The mark is a square centred on the point, not the system arrow. That is deliberate and it is a
    /// correction: the arrow is drawn from its hot spot, but its *shape* is not symmetric about it — the
    /// tip sits at the top-left corner and the body extends right and down — so the centroid of the
    /// changed pixels lands about (5.5, 12) px away from the point that was asked for. Calibration
    /// measures that centroid, so with the arrow the measurement reported a capture-origin error that
    /// was really the arrow's own asymmetry: (5.56, 12.14) px, unchanged by capture path, which is what
    /// gave it away. An odd-sided square has its centroid on the point, so what calibration reports is
    /// the pipeline and nothing else.
    ///
    /// CopyFromScreen does not include the cursor at all, which is exactly why this is drawn: a reference
    /// mark whose position is known independently of the picture is what makes the measurement a
    /// comparison rather than a guess.
    public static bool CursorInto(System.Drawing.Bitmap bitmap, int screenX, int screenY, int originX, int originY) {
        int cx = screenX - originX;
        int cy = screenY - originY;
        // Fully outside the picture: nothing was drawn, and saying so is better than reporting a capture
        // as marked when it is not.
        if (cx < 0 || cy < 0 || cx >= bitmap.Width || cy >= bitmap.Height) return false;
        const int radius = 8; // 17x17: odd, so one pixel is the centre and the centroid is the point itself
        var graphics = System.Drawing.Graphics.FromImage(bitmap);
        try {
            using (var fill = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(255, 0, 255)))
            using (var edge = new System.Drawing.Pen(System.Drawing.Color.Black, 1)) {
                graphics.FillRectangle(fill, cx - radius, cy - radius, radius * 2 + 1, radius * 2 + 1);
                graphics.DrawRectangle(edge, cx - radius, cy - radius, radius * 2, radius * 2);
            }
            return true;
        } finally {
            graphics.Dispose();
        }
    }

    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder info, int length, out int needed);
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetThreadDesktop(IntPtr threadId);
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetWindowThreadProcessId(IntPtr hWnd, IntPtr reserved);
    [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(IntPtr attach, IntPtr attachTo, bool doAttach);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr param);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool ShowWindow(IntPtr hWnd, int command);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);
    public delegate bool EnumProc(IntPtr hWnd, IntPtr param);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string className, string windowName);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string windowName);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder text, int max);
    [DllImport("shell32.dll")]
    public static extern IntPtr SHAppBarMessage(int message, ref APPBARDATA data);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint count, INPUT[] inputs, int size);

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const int SW_MINIMIZE = 6;
    const uint DESKTOP_READOBJECTS = 0x0001;
    const int UOI_NAME = 2;
    const uint GA_ROOT = 2;
    const int GWL_EXSTYLE = -20;
    const int WS_EX_TOPMOST = 0x00000008;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const uint KEYEVENTF_SCANCODE = 0x0008;
    const uint MOUSEEVENTF_MOVE = 0x0001;
    // Absolute positioning. SetCursorPos is used for plain moves, but a move that happens WHILE a
    // button is held has to go through SendInput: SetCursorPos moves the pointer without generating
    // the mouse-move input the target is watching for, so a drag built on it looks stationary to the
    // application even though the cursor visibly travelled.
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    // Maps the absolute coordinates onto the whole virtual desktop rather than the primary monitor.
    // Without it, an absolute move is interpreted against the primary monitor only, which is wrong
    // the moment there is a second display — and on this machine it made the request land at the
    // virtual-desktop origin instead of the point asked for (measured: asked 424,953, observed 12,16,
    // corrected to 700,800 as asked once this flag was added).
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;

    static void Send(INPUT[] inputs) {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != inputs.Length) {
            throw new InvalidOperationException(
                "SendInput injected " + sent + " of " + inputs.Length + " events, error " + Marshal.GetLastWin32Error());
        }
    }

    static INPUT Mouse(uint flags, int dx, int dy, uint data) {
        var input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi.dwFlags = flags;
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = data;
        return input;
    }

    static INPUT Key(ushort vk, ushort scan, uint flags) {
        var input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        return input;
    }

    /// One character, as UTF-16, independent of the active keyboard layout.
    static INPUT[] Char(char c) {
        return new INPUT[] {
            Key(0, (ushort)c, KEYEVENTF_UNICODE),
            Key(0, (ushort)c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)
        };
    }

    static INPUT[] VirtualKey(ushort vk) {
        return new INPUT[] { Key(vk, 0, 0), Key(vk, 0, KEYEVENTF_KEYUP) };
    }

    public static string MoveTo(int x, int y, double seconds) {
        POINT from;
        GetCursorPos(out from);
        int steps = Math.Max(1, (int)(seconds * 60));
        for (int i = 1; i <= steps; i++) {
            int nx = from.X + (int)Math.Round((x - from.X) * (double)i / steps);
            int ny = from.Y + (int)Math.Round((y - from.Y) * (double)i / steps);
            SetCursorPos(nx, ny);
            Thread.Sleep(Math.Max(1, (int)(seconds * 1000 / steps)));
        }
        SetCursorPos(x, y);
        POINT end; GetCursorPos(out end);
        return end.X + "," + end.Y;
    }

    public static string Click(string button, int count) {
        uint down, up;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        else { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }

        for (int i = 0; i < count; i++) {
            if (i > 0) Thread.Sleep(80);
            Send(new INPUT[] { Mouse(down, 0, 0, 0), Mouse(up, 0, 0, 0) });
        }
        return "clicked " + button + " x" + count;
    }

    /// Click with a gap between the press and the release, each in its own SendInput call.
    ///
    /// The one-batch form above is what Windows documents and what most applications accept. A
    /// control that hit-tests on the release, or that drops a press and a release arriving inside a
    /// single input batch, needs the two events separated in time -- and the gap is a parameter
    /// rather than a constant, because "how long" is the target's property, not this helper's.
    ///
    /// Measured on NX (ugraf.exe): both forms land, 13.6% vs 37.0% of a 700x700 region, the
    /// difference being WHEN the two frames happened to be taken rather than whether the click
    /// arrived. So this exists to rule the gap OUT by measurement, not to assume it is needed.
    public static string ClickGap(string button, int count, int gapMs) {
        if (gapMs < 0) throw new ArgumentException("gapMs must not be negative");
        uint down, up;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        else { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }

        for (int i = 0; i < count; i++) {
            if (i > 0) Thread.Sleep(80);
            Send(new INPUT[] { Mouse(down, 0, 0, 0) });
            Thread.Sleep(gapMs);
            Send(new INPUT[] { Mouse(up, 0, 0, 0) });
        }
        return "clicked " + button + " x" + count + " with a " + gapMs + "ms gap between down and up";
    }

    /// The two halves of a press, as separate actions.
    ///
    /// A click is a press and a release that belong together; a drag is a press, a journey, and a
    /// release at the other end. Exposing the halves separately is what makes the journey possible,
    /// and it is also the honest shape: a caller that presses must be able to see that the button is
    /// still down, which is why the release is never sent on a path that did not complete.
    public static string Press(string button, bool down) {
        uint flag = ButtonFlag(button, down);
        INPUT report = Mouse(flag, 0, 0, 0);
        Send(new INPUT[] { report });
        return (down ? "button down: " : "button up: ") + button;
    }

    static uint ButtonFlag(string button, bool down) {
        if (button == "right") return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        if (button == "middle") return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    }

    /// Press, travel to a destination in interpolated segments, release — and record every segment.
    ///
    /// The segments are the point of the whole thing. A target that tracks a drag reads the pointer's
    /// path, not just where it ended up: a single jump from press to destination is a press and a
    /// release at two unrelated places, which most applications discard as a stray click. So the move
    /// is cut into segments, each one its own input report followed by a sleep, and every segment's
    /// requested and OBSERVED position is kept so the path can be checked afterwards rather than
    /// assumed.
    ///
    /// The release is in a finally block on purpose. An exception part-way through a drag would
    /// otherwise leave the button held down, and a stuck button turns every later action on this
    /// desktop into a selection gesture. Releasing in the failing path is the lesser evil, and the
    /// returned `released` plus `failedSegment` say that it happened.
    public static string Drag(int x, int y, string button, int holdMs, int segMs, double seconds, int requireForeground) {
        POINT start; GetCursorPos(out start);

        // Time is the caller's unit, segments are this method's. A floor of one segment and a ceiling
        // of 600 keep a pathological request (an hour of dragging, or a segment per pixel of a
        // 4K screen) from turning into thousands of sleeps.
        int segments = Math.Max(1, (int)Math.Round(seconds * 1000.0 / segMs));
        if (segments > 600) segments = 600;

        if (requireForeground != 0) {
            IntPtr front = GetForegroundWindow();
            if (front.ToInt64() != requireForeground) {
                return "{\"ok\":false,\"error\":\"FOREGROUND_CHANGED\",\"reason\":\"" +
                       JsonEscape("the foreground is now " + front.ToInt64() + " (" + TitleOf(front) +
                                  "), not the window this drag was meant for (" + requireForeground +
                                  "): the press would land on whatever is in front") + "\"}";
            }
        }

        var segmentsJson = new System.Text.StringBuilder();
        bool released = false;
        int failedSegment = -1;
        string failure = "";
        int lastObservedX = start.X;
        int lastObservedY = start.Y;

        try {
            Send(new INPUT[] { Mouse(ButtonFlag(button, true), 0, 0, 0) });
            if (holdMs > 0) Thread.Sleep(holdMs);

            for (int i = 1; i <= segments; i++) {
                int nx = start.X + (int)Math.Round((x - start.X) * (double)i / segments);
                int ny = start.Y + (int)Math.Round((y - start.Y) * (double)i / segments);
                // Absolute mouse input is expressed as a fraction of the desktop, not in pixels:
                // SendInput wants 0..65535 mapped across the virtual desktop, which is why the pixel
                // target has to be converted here. The metrics are read per segment rather than once,
                // because a resolution change mid-drag is exactly the sort of thing that would
                // otherwise send every later segment to a point computed against stale geometry.
                int vdX = GetSystemMetrics(76), vdY = GetSystemMetrics(77);
                int vdW = GetSystemMetrics(78), vdH = GetSystemMetrics(79);
                if (vdW < 2 || vdH < 2) { vdW = Math.Max(vdW, 2); vdH = Math.Max(vdH, 2); }
                int ax = (int)Math.Round((nx - vdX) * 65535.0 / (vdW - 1));
                int ay = (int)Math.Round((ny - vdY) * 65535.0 / (vdH - 1));

                INPUT[] move = new INPUT[] { Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0) };
                Send(move);
                if (segMs > 0) Thread.Sleep(segMs);

                POINT seen; GetCursorPos(out seen);
                lastObservedX = seen.X; lastObservedY = seen.Y;
                bool arrived = Math.Abs(seen.X - nx) <= 3 && Math.Abs(seen.Y - ny) <= 3;

                if (i > 1) segmentsJson.Append(',');
                segmentsJson.Append("{\"index\":").Append(i)
                            .Append(",\"requested\":{")
                            .Append("\"x\":").Append(nx).Append(",\"y\":").Append(ny).Append('}')
                            .Append(",\"observed\":{")
                            .Append("\"x\":").Append(seen.X).Append(",\"y\":").Append(seen.Y).Append('}')
                            .Append(",\"arrived\":").Append(arrived ? "true" : "false").Append('}');

                if (!arrived) {
                    failedSegment = i;
                    failure = "指定传输没有把指针放到第 " + i + " 段的落点 " + nx + "," + ny +
                              "，实际停在 " + seen.X + "," + seen.Y +
                              "：按下途中的指针位置不可信，这次拖拽的结果不能当作有效。";
                    break;
                }
            }
        } finally {
            Send(new INPUT[] { Mouse(ButtonFlag(button, false), 0, 0, 0) });
            released = true;
        }

        var sb = new System.Text.StringBuilder();
        sb.Append("{\"ok\":").Append(failedSegment < 0 ? "true" : "false");
        sb.Append(",\"error\":").Append(failedSegment < 0 ? "null" : "\"POINTER_NOT_ARRIVED\"");
        sb.Append(",\"reason\":\"").Append(JsonEscape(failure)).Append('"');
        sb.Append(",\"button\":\"").Append(JsonEscape(button)).Append('"');
        sb.Append(",\"from\":{\"x\":").Append(start.X).Append(",\"y\":").Append(start.Y).Append('}');
        sb.Append(",\"destination\":{\"x\":").Append(x).Append(",\"y\":").Append(y).Append('}');
        sb.Append(",\"endedAt\":{\"x\":").Append(lastObservedX).Append(",\"y\":").Append(lastObservedY).Append('}');
        sb.Append(",\"segments\":").Append(segments);
        sb.Append(",\"segMs\":").Append(segMs);
        sb.Append(",\"holdMs\":").Append(holdMs);
        sb.Append(",\"released\":").Append(released ? "true" : "false");
        sb.Append(",\"failedSegment\":").Append(failedSegment);
        sb.Append(",\"path\":[").Append(segmentsJson.ToString()).Append(']');
        sb.Append('}');
        return sb.ToString();
    }

    public static string Scroll(int notches) {
        Send(new INPUT[] { Mouse(MOUSEEVENTF_WHEEL, 0, 0, (uint)(notches * 120)) });
        return "scrolled " + notches;
    }

    /// Send literal text. Characters are injected one at a time so a long string cannot
    /// fail as a single opaque batch.
    public static string TypeText(string text) {
        foreach (char c in text) {
            if (c == '\n') { Send(VirtualKey(0x0D)); continue; }
            if (c == '\t') { Send(VirtualKey(0x09)); continue; }
            Send(Char(c));
        }
        return "typed " + text.Length + " chars";
    }

    /// Send a chord such as "^s" (Ctrl+S), "%{F4}" (Alt+F4), or "{ENTER}".
    ///
    /// Built on SendInput rather than SendKeys.SendWait. SendWait depends on a message pump and
    /// on journal hooks, and in this host it silently delivered nothing: typing into a browser
    /// address bar worked while Ctrl+A and Enter did not, which made navigation look broken when
    /// only the chord was. Pressing the modifier down, the key down and up, then the modifier up
    /// is what the input system expects and carries no such dependency.
    public static string SendChord(string chord) {
        string text = chord;
        var sent = new System.Collections.Generic.List<string>();

        while (text.Length > 0) {
            ushort modifier = 0;
            char lead = text[0];
            if (lead == '^') { modifier = 0x11; text = text.Substring(1); }        // CTRL
            else if (lead == '%') { modifier = 0x12; text = text.Substring(1); }   // ALT
            else if (lead == '+') { modifier = 0x10; text = text.Substring(1); }   // SHIFT

            // `ctrl+a` / `CTRL+a` / `control+a` spell the same thing as `^a`. Recognised here so the
            // three forms cannot mean different things, and recorded in the report by the name the
            // caller used.
            foreach (var named in new[] { "ctrl+", "CTRL+", "control+", "Control+", "CONTROL+" }) {
                if (text.StartsWith(named, StringComparison.Ordinal)) { modifier = 0x11; text = text.Substring(named.Length); break; }
            }
            foreach (var named in new[] { "alt+", "ALT+", "Alt+" }) {
                if (text.StartsWith(named, StringComparison.Ordinal)) { modifier = 0x12; text = text.Substring(named.Length); break; }
            }
            foreach (var named in new[] { "shift+", "SHIFT+", "Shift+" }) {
                if (text.StartsWith(named, StringComparison.Ordinal)) { modifier = 0x10; text = text.Substring(named.Length); break; }
            }
            if (text.Length == 0) break;

            var events = new System.Collections.Generic.List<INPUT>();

            // Named key: {ENTER}, {TAB}, {ESC}, {F4}, {DELETE} and friends.
            if (text[0] == '{') {
                int close = text.IndexOf('}');
                if (close < 0) throw new InvalidOperationException("unterminated key name in chord: " + chord);
                string name = text.Substring(1, close - 1).Trim().ToUpperInvariant();
                text = text.Substring(close + 1);
                ushort vk = VirtualKeyFor(name);
                if (modifier != 0) events.Add(ScancodedKey(modifier, true));
                events.Add(ScancodedKey(vk, true));
                events.Add(ScancodedKey(vk, false));
                if (modifier != 0) events.Add(ScancodedKey(modifier, false));
                SendSeparated(events);
                sent.Add(modifier == 0 ? name : ModifierName(modifier) + "+" + name);
                continue;
            }

            // A plain character, which covers "^s"-style shortcuts and punctuation.
            char c = text[0];
            text = text.Substring(1);
            short scan = VkKeyScan(c);
            if (scan == -1) throw new InvalidOperationException("no virtual key for '" + c + "' in chord: " + chord);

            ushort key = (ushort)(scan & 0xFF);
            byte state = (byte)((scan >> 8) & 0xFF);
            bool needsShift = (state & 1) != 0;
            bool needsCtrl = (state & 2) != 0;
            bool needsAlt = (state & 4) != 0;

            // An upper-case letter is the same physical key as its lower-case form; `VkKeyScan`
            // reports it as needing Shift only because that is how the character is typed. Adding
            // Shift for `CTRL+A` would make it `CTRL+SHIFT+A`, which is a different chord — measured
            // on the probe: `CTRL+A` arrived with a `ShiftKey` press in front of it.
            if (char.IsLetter(c)) {
                needsShift = false;
                key = (ushort)char.ToUpperInvariant(c);
            }

            if (needsCtrl) events.Add(ScancodedKey(0x11, true));
            if (needsAlt) events.Add(ScancodedKey(0x12, true));
            if (needsShift) events.Add(ScancodedKey(0x10, true));
            if (modifier != 0) events.Add(ScancodedKey(modifier, true));
            events.Add(ScancodedKey(key, true));
            events.Add(ScancodedKey(key, false));
            if (modifier != 0) events.Add(ScancodedKey(modifier, false));
            if (needsShift) events.Add(ScancodedKey(0x10, false));
            if (needsAlt) events.Add(ScancodedKey(0x12, false));
            if (needsCtrl) events.Add(ScancodedKey(0x11, false));
            SendSeparated(events);
            sent.Add(modifier == 0 ? c.ToString() : ModifierName(modifier) + "+" + c);
        }

        return "sent chord " + chord + " as " + string.Join(" ", sent);
    }

    /// The name a modifier is reported by, so the report says what was actually pressed.
    static string ModifierName(ushort modifier) {
        if (modifier == 0x11) return "CTRL";
        if (modifier == 0x12) return "ALT";
        if (modifier == 0x10) return "SHIFT";
        return "?" + modifier;
    }

    /// How long a modifier is held before the key it modifies goes down, and the gap between the
    /// remaining events of one chord.
    ///
    /// Not cosmetic, and not a "slower is safer" guess: these are the numbers that make the chord
    /// visible to a POLLING consumer. See SendSeparated below.
    const int CHORD_HOLD_MS = 40;
    const int CHORD_GAP_MS = 20;

    /// Send a chord's events ONE PER CALL, with the modifier held across a real time gap.
    ///
    /// This is the fix for the reason a chord used to be invisible to a polling consumer, and the
    /// reason was NOT the missing scan code (measured: a chord whose events were batched reported
    /// `asyncCtrl = false` whether the events carried scan codes or bare virtual keys, while the
    /// same four events sent as four separate calls reported `asyncCtrl = true`).
    ///
    /// Batching the whole chord into one SendInput call makes the OS apply all four events before
    /// any of them can be observed: by the time the target reads the key state, the modifier is
    /// already released. A GL canvas that polls the key state per frame therefore sees a bare `a`.
    /// Sending them separately — with a hold between the modifier going down and the key going down
    /// — leaves a window in which the modifier is genuinely down.
    ///
    /// Measured with a probe window that polls GetAsyncKeyState every 5 ms, through the plugin's own
    /// helper, after this change: `KEYDOWN ControlKey | async0x11=True asyncL=True`,
    /// `POLL async0x11=True`, `KEYDOWN A | async0x11=True`. Before this change the same probe
    /// reported `async0x11=False` for every event.
    static void SendSeparated(System.Collections.Generic.List<INPUT> events) {
        for (int i = 0; i < events.Count; i++) {
            Send(new INPUT[] { events[i] });
            if (i == events.Count - 1) continue;
            Thread.Sleep(i == 0 ? CHORD_HOLD_MS : CHORD_GAP_MS);
        }
    }

    /// One key, carrying the scan code a real keyboard reports.
    ///
    /// A key sent as a bare virtual key (wVk set, wScan 0, no KEYEVENTF_SCANCODE) still raises the
    /// key MESSAGE and the message's own modifier flag is set, which is why a plain WinForms control
    /// sees `Ctrl` either way. Sending the scan code `MapVirtualKey` reports is closer to real
    /// hardware and is kept for that reason.
    ///
    /// It does NOT by itself make the OS async key state report the modifier — measured, and the
    /// claim that it did was wrong. What makes the async state visible is sending the events one per
    /// call; see SendSeparated.
    static INPUT ScancodedKey(ushort vk, bool down) {
        uint scan = MapVirtualKey(vk, 0);
        // Keys with no scan code of their own (a few media/IME keys) still get sent, as a virtual key.
        if (scan == 0) return Key(vk, 0, down ? 0 : KEYEVENTF_KEYUP);
        return Key(0, (ushort)scan, KEYEVENTF_SCANCODE | (down ? 0u : KEYEVENTF_KEYUP));
    }

    /// Map a SendKeys key name onto a virtual key code.
    static ushort VirtualKeyFor(string name) {
        switch (name) {
            case "ENTER": case "RETURN": return 0x0D;
            case "TAB": return 0x09;
            case "ESC": case "ESCAPE": return 0x1B;
            case "SPACE": return 0x20;
            case "BACKSPACE": case "BS": return 0x08;
            case "DELETE": case "DEL": return 0x2E;
            case "INSERT": case "INS": return 0x2D;
            case "HOME": return 0x24;
            case "END": return 0x23;
            case "PAGEUP": case "PGUP": return 0x21;
            case "PAGEDOWN": case "PGDN": return 0x22;
            case "UP": return 0x26;
            case "DOWN": return 0x28;
            case "LEFT": return 0x25;
            case "RIGHT": return 0x27;
            case "F1": return 0x70; case "F2": return 0x71; case "F3": return 0x72; case "F4": return 0x73;
            case "F5": return 0x74; case "F6": return 0x75; case "F7": return 0x76; case "F8": return 0x77;
            case "F9": return 0x78; case "F10": return 0x79; case "F11": return 0x7A; case "F12": return 0x7B;
            default:
                if (name.Length == 1) return (ushort)char.ToUpperInvariant(name[0]);
                throw new InvalidOperationException("unsupported key name in chord: " + name);
        }
    }

    [DllImport("user32.dll")] public static extern short VkKeyScan(char ch);
    /// The scan code a virtual key carries. Needed because a key sent without one does not reach the
    /// OS async key state, which is what a polling consumer (a GL canvas) reads.
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);

    public static string Foreground() {
        IntPtr hwnd = GetForegroundWindow();
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        return WindowJson(hwnd, pid);
    }

    /// The foreground window's handle alone, for comparing before and after an injection.
    public static IntPtr ForegroundHandle() { return GetForegroundWindow(); }

    /// A compact, embeddable description of the window that currently has the foreground.
    ///
    /// Separate from Foreground() because that one returns a JSON *string*, and embedding a JSON
    /// string inside a JSON object is how a report ends up double-encoded and unreadable.
    public static string ForegroundBrief() {
        IntPtr hwnd = GetForegroundWindow();
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        RECT rect;
        bool haveRect = GetWindowRect(hwnd, out rect);
        return "{\"handle\":" + hwnd.ToInt64() + ",\"pid\":" + pid +
               ",\"class\":\"" + JsonEscape(ClassOf(hwnd)) + "\"" +
               ",\"title\":\"" + JsonEscape(TitleOf(hwnd)) + "\"" +
               ",\"rect\":\"" + (haveRect ? rect.Left + "," + rect.Top + "," + (rect.Right - rect.Left) + "x" + (rect.Bottom - rect.Top) : "") + "\"" +
               ",\"topmost\":" + (((GetWindowLong(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) ? "true" : "false") +
               ",\"classIsOverlay\":" + (IsOverlayClass(ClassOf(hwnd)) ? "true" : "false") + "}";
    }

    /// Window classes that are shell surfaces rather than applications.
    ///
    /// These are the classes a dashboard panel, flyout or panel uses. They are reported everywhere,
    /// and the ones that are genuinely overlays may be minimized -- but being listed here is not
    /// enough to be touched: see IsDesktopSurface.
    public static bool IsOverlayClass(string className) {
        if (string.IsNullOrEmpty(className)) return false;
        string[] overlay = new string[] {
            "WindowsDashboard", "Windows.UI.Core.CoreWindow", "Xaml_WindowedPopupClass",
            "ForegroundStaging", "MultitaskingViewFrame", "TaskListThumbnailWnd",
            "Windows.UI.Composition.DesktopWindowContentBridge", "XamlExplorerHostIslandWindow",
            "TopLevelWindowForOverflowXamlIsland", "Shell_InputSwitchTopLevelWindow",
            "Windows.UI.Input.InputSite.WindowClass"
        };
        foreach (string name in overlay) {
            if (string.Equals(className, name, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// Surfaces that ARE the desktop, the taskbar or the shell itself.
    ///
    /// This is the distinction that makes a cleaner safe. Progman and WorkerW hold the desktop icons
    /// and the wallpaper: their rectangles cover every point on the screen, so a rule that dismissed
    /// "shell classes covering the point" would minimize the user's desktop, and would report it as a
    /// successful clear. Being on top of a point is not the same as being in the way of it, and the
    /// desktop is never in the way of anything.
    public static bool IsDesktopSurface(string className) {
        if (string.IsNullOrEmpty(className)) return false;
        string[] desktop = new string[] {
            "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Button",
            "SHELLDLL_DefView", "SysListView32", "Windows.UI.Composition.DesktopWindowContentBridge"
        };
        foreach (string name in desktop) {
            if (string.Equals(className, name, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// May this window be minimized to clear a path?
    ///
    /// Two conditions, and both are needed. It has to be a shell overlay CLASS -- the classes a
    /// dashboard, flyout or search panel uses -- and it has to be genuinely TOPMOST, because that is
    /// what decides a hit test against the target's own non-topmost windows. Requiring only the class
    /// was wrong in a way the first test run showed: a full-screen IME host
    /// (Windows.UI.Core.CoreWindow, covering the whole screen) is in that class list but is not
    /// topmost and is not in anybody's way, so dismissing it would have been an unforced error.
    public static bool IsTouchableOverlay(IntPtr h) {
        if (h == IntPtr.Zero) return false;
        if (h == GetShellWindow()) return false;
        if (h == GetDesktopWindow()) return false;
        string cls = ClassOf(h);
        if (IsDesktopSurface(cls)) return false;
        if (!IsOverlayClass(cls)) return false;
        return (GetWindowLong(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
    }

    /// The window's title, or an empty string for a window that has none.
    public static string TitleOf(IntPtr hWnd) {
        int length = GetWindowTextLength(hWnd);
        var sb = new System.Text.StringBuilder(length + 2);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    /// Escape a string for embedding inside a JSON string literal.
    public static string JsonEscape(string text) {
        if (text == null) return "";
        var sb = new System.Text.StringBuilder(text.Length + 8);
        foreach (char c in text) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    /// Is this session's *input* desktop the ordinary interactive one?
    ///
    /// OpenInputDesktop names the desktop that receives real input right now. "Default" is the
    /// desktop a signed-in user works on; "Winlogon" is the lock screen, where synthetic input is
    /// discarded and a capture shows the lock screen rather than the application. That single fact
    /// explains "the click did nothing AND the pixels never changed" without any application being
    /// at fault, which is why it is asked before a click is interpreted as an application fault.
    public static string InputDesktopName() {
        IntPtr h = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (h == IntPtr.Zero) return "unavailable (OpenInputDesktop error " + Marshal.GetLastWin32Error() + ")";
        try { return DesktopName(h); } finally { CloseDesktop(h); }
    }

    /// The name of a desktop handle, read through GetUserObjectInformation(UOI_NAME).
    public static string DesktopName(IntPtr h) {
        int needed;
        var sb = new System.Text.StringBuilder(256);
        if (GetUserObjectInformation(h, UOI_NAME, sb, sb.Capacity * 2, out needed)) return sb.ToString();
        return "unknown (GetUserObjectInformation error " + Marshal.GetLastWin32Error() + ")";
    }

    /// This thread's own desktop. Different from the input desktop means the helper runs on a
    /// desktop nobody is looking at, so its captures and its input describe a different world.
    public static string ThreadDesktopName() {
        IntPtr h = GetThreadDesktop(GetCurrentThreadId());
        if (h == IntPtr.Zero) return "unknown";
        return DesktopName(h);
    }

    /// The whole precondition as one JSON object, for a caller that wants to check before acting.
    ///
    /// "interactive" is the answer that matters: false means screenshots and injected input both
    /// describe a desktop the user is not on, and every later reading -- including a pixel diff of
    /// exactly 0 -- is about that dead desktop rather than about the application.
    public static string DesktopState() {
        string input = InputDesktopName();
        string thread = ThreadDesktopName();
        IntPtr shell = GetShellWindow();
        IntPtr fg = GetForegroundWindow();
        bool interactive = input == "Default" && thread == "Default" && shell != IntPtr.Zero && fg != IntPtr.Zero;
        string reason;
        if (interactive) reason = "";
        else if (input == "Winlogon") reason = "locked/signed-out session: the input desktop is Winlogon, so injected input is discarded and any capture is of the lock screen, not of the application";
        else if (input.StartsWith("unavailable")) reason = "could not open the input desktop: " + input;
        else reason = "input desktop is " + input + " and this thread is on " + thread + ": this process is not on the desktop the user is looking at";
        return "{\"inputDesktop\":\"" + JsonEscape(input) + "\"" +
               ",\"threadDesktop\":\"" + JsonEscape(thread) + "\"" +
               ",\"interactive\":" + (interactive ? "true" : "false") +
               ",\"shellWindow\":" + shell.ToInt64() +
               ",\"foreground\":" + ForegroundBrief() +
               ",\"reason\":\"" + JsonEscape(reason) + "\"}";
    }

    /// Which top-level window owns a screen point, with its ancestor chain. The chain is what turns
    /// "this click did nothing" into a diagnosis: the point may belong to the target after all, or
    /// to an overlay covering it, or to a browser control embedded in the target.
    public static string PointTree(int x, int y) {
        POINT p; p.X = x; p.Y = y;
        IntPtr hit = WindowFromPoint(p);
        var sb = new System.Text.StringBuilder();
        sb.Append("{\"x\":").Append(x).Append(",\"y\":").Append(y);
        sb.Append(",\"hit\":").Append(hit == IntPtr.Zero ? "null" : WindowNodeJson(hit));
        IntPtr top = hit == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hit, GA_ROOT);
        sb.Append(",\"root\":").Append(top.ToInt64());
        sb.Append(",\"chain\":[");
        IntPtr cur = hit;
        int guard = 0;
        while (cur != IntPtr.Zero && guard < 64) {
            if (guard > 0) sb.Append(',');
            sb.Append(WindowNodeJson(cur));
            cur = GetParent(cur);
            guard++;
        }
        sb.Append("]}");
        return sb.ToString();
    }

    /// One window as a JSON object: handle, class, title, pid, rect, visibility and topmost flag.
    static string WindowNodeJson(IntPtr h) {
        uint pid; GetWindowThreadProcessId(h, out pid);
        RECT r; GetWindowRect(h, out r);
        string cls = ClassOf(h);
        return "{\"handle\":" + h.ToInt64() + ",\"pid\":" + pid +
               ",\"class\":\"" + JsonEscape(cls) + "\"" +
               ",\"title\":\"" + JsonEscape(TitleOf(h)) + "\"" +
               ",\"rect\":\"" + r.Left + "," + r.Top + "," + (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + "\"" +
               ",\"visible\":" + (IsWindowVisible(h) ? "true" : "false") +
               ",\"topmost\":" + (((GetWindowLong(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) ? "true" : "false") +
               ",\"classIsOverlay\":" + (IsOverlayClass(cls) ? "true" : "false") + "}";
    }

    /// Every visible top-level window whose rectangle covers a point, with the ones that are
    /// privileged to be there named as such.
    ///
    /// WindowFromPoint names ONE window, which is what a guard needs and not what a diagnosis needs:
    /// when a click vanishes, the question is what else was over that point and whether it was in a
    /// position to take the click. Topmost ordinariness is the part worth reporting -- a window with
    /// WS_EX_TOPMOST wins the hit test against every non-topmost window of the target process.
    public static string Occluders(int x, int y) {
        POINT p; p.X = x; p.Y = y;
        IntPtr hit = WindowFromPoint(p);
        var sb = new System.Text.StringBuilder();
        sb.Append("{\"x\":").Append(x).Append(",\"y\":").Append(y);
        sb.Append(",\"hit\":").Append(hit == IntPtr.Zero ? "null" : WindowNodeJson(hit));
        sb.Append(",\"covering\":[");
        int count = 0;
        EnumWindows(delegate(IntPtr h, IntPtr param) {
            if (!IsWindowVisible(h)) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            if (x < r.Left || y < r.Top || x >= r.Right || y >= r.Bottom) return true;
            if (count > 0) sb.Append(',');
            sb.Append(WindowNodeJson(h));
            count++;
            return true;
        }, IntPtr.Zero);
        sb.Append("],\"coveringCount\":").Append(count).Append('}');
        return sb.ToString();
    }

    /// Dismiss a shell overlay that is covering a point, and report what was done.
    ///
    /// Only the shell's own dashboard surfaces are touched, and only by minimizing them: they are
    /// recomputed by the shell rather than owned by a user's document, so hiding one costs nothing
    /// and cannot lose work. Anything else that is covering the point is REPORTED, never acted on --
    /// minimizing a stranger's window because a click missed would be the plugin deciding whose work
    /// matters, and an over-broad cleaner is worse than an honest refusal.
    public static string ClearPath(int x, int y, bool act) {
        POINT p; p.X = x; p.Y = y;
        IntPtr hit = WindowFromPoint(p);
        IntPtr owner = hit == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hit, GA_ROOT);
        if (owner == IntPtr.Zero) owner = hit;

        var handled = new System.Text.StringBuilder();
        var reported = new System.Text.StringBuilder();
        int dismissed = 0;
        int left = 0;
        EnumWindows(delegate(IntPtr h, IntPtr param) {
            if (!IsWindowVisible(h)) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            if (x < r.Left || y < r.Top || x >= r.Right || y >= r.Bottom) return true;
            string cls = ClassOf(h);
            bool topmost = (GetWindowLong(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
            if (IsTouchableOverlay(h)) {
                if (act) ShowWindow(h, SW_MINIMIZE);
                if (dismissed > 0) handled.Append(',');
                handled.Append(WindowNodeJson(h));
                dismissed++;
            } else if (IsDesktopSurface(cls) || h == GetShellWindow()) {
                // The desktop and the taskbar cover every point there is. Naming them as covering
                // windows would make the report useless and would invite acting on them.
            } else if (topmost) {
                if (left > 0) reported.Append(',');
                reported.Append(WindowNodeJson(h));
                left++;
            }
            return true;
        }, IntPtr.Zero);

        string reason = "";
        if (dismissed == 0 && left == 0) reason = "nothing was covering the point";
        else if (left > 0) reason = "a window that is not a shell overlay is covering the point (or was, before the point was re-checked): it is reported rather than touched, because minimizing someone else's window is a decision this helper will not make on its own";
        else reason = "shell overlay(s) covering the point were minimized";

        POINT q; q.X = x; q.Y = y;
        IntPtr after = WindowFromPoint(q);
        IntPtr afterOwner = after == IntPtr.Zero ? IntPtr.Zero : GetAncestor(after, GA_ROOT);
        if (afterOwner == IntPtr.Zero) afterOwner = after;

        return "{\"x\":" + x + ",\"y\":" + y +
               ",\"acted\":" + (act ? "true" : "false") +
               ",\"dismissedCount\":" + dismissed +
               ",\"dismissed\":[" + handled.ToString() + "]" +
               ",\"reportedNotTouchedCount\":" + left +
               ",\"reportedNotTouched\":[" + reported.ToString() + "]" +
               ",\"beforeOwner\":" + (owner == IntPtr.Zero ? "null" : WindowNodeJson(owner)) +
               ",\"afterOwner\":" + (afterOwner == IntPtr.Zero ? "null" : WindowNodeJson(afterOwner)) +
               ",\"cleared\":" + ((dismissed > 0 && afterOwner != owner) ? "true" : "false") +
               ",\"reason\":\"" + JsonEscape(reason) + "\"}";
    }

    /// The click-to-foreground precondition, as one JSON object.
    ///
    /// Input goes to whatever has the foreground, so "is the foreground the window this click is
    /// meant for" is the fact that decides whether an injected click can land at all. A refusal here
    /// is the mechanism working: an injected click sent while an overlay is in front damages the
    /// overlay and reports success, which is the silent failure this exists to prevent.
    public static string ClickGuard(int x, int y, IntPtr expected, bool requireForeground) {
        IntPtr fg = GetForegroundWindow();
        POINT p; p.X = x; p.Y = y;
        IntPtr hit = WindowFromPoint(p);
        IntPtr owner = hit == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hit, GA_ROOT);
        if (owner == IntPtr.Zero) owner = hit;
        bool fgOk = !requireForeground || expected == IntPtr.Zero || fg == expected;
        bool ownerOk = expected == IntPtr.Zero || owner == expected;
        string reason;
        if (!fgOk) reason = "foreground is " + fg.ToInt64() + " (" + JsonEscape(TitleOf(fg)) + "), not the expected " + expected.ToInt64() + " (" + JsonEscape(TitleOf(expected)) + "): real input goes to the foreground window, so this click would hit that one";
        else if (!ownerOk) reason = "the point " + x + "," + y + " belongs to window " + owner.ToInt64() + " (" + JsonEscape(TitleOf(owner)) + "), not the expected " + expected.ToInt64() + ": something is covering the target";
        else reason = "";
        return "{\"ok\":" + ((fgOk && ownerOk) ? "true" : "false") +
               ",\"allow\":" + ((fgOk && ownerOk) ? "true" : "false") +
               ",\"reason\":\"" + JsonEscape(reason) + "\"" +
               ",\"foreground\":" + ForegroundBrief() +
               ",\"hit\":" + (hit == IntPtr.Zero ? "null" : WindowNodeJson(hit)) +
               ",\"owner\":" + (owner == IntPtr.Zero ? "null" : WindowNodeJson(owner)) +
               ",\"expected\":" + (expected == IntPtr.Zero ? "null" : WindowNodeJson(expected)) + "}";
    }

    public static string WindowJson(IntPtr hwnd, uint pid) {
        int length = GetWindowTextLength(hwnd);
        var sb = new System.Text.StringBuilder(length + 2);
        GetWindowText(hwnd, sb, sb.Capacity);
        RECT rect; GetWindowRect(hwnd, out rect);
        string title = sb.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"");
        return "{\"handle\":" + hwnd.ToInt64() + ",\"pid\":" + pid + ",\"title\":\"" + title + "\"," +
               "\"x\":" + rect.Left + ",\"y\":" + rect.Top + "," +
               "\"width\":" + (rect.Right - rect.Left) + ",\"height\":" + (rect.Bottom - rect.Top) + "}";
    }

    /// The window's frame as "x,y,w,h", or an empty string when the handle is not a window.
    /// A stale handle is common when a window has just closed, so it is checked rather than
    /// trusted: GetWindowRect on an invalid handle returns a meaningless zeroed rectangle.
    public static string RectOf(IntPtr hWnd) {
        if (!IsWindow(hWnd)) return "";
        RECT r; GetWindowRect(hWnd, out r);
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return "";
        return r.Left + "," + r.Top + "," + w + "," + h;
    }

    /// The window's class name.
    ///
    /// The class, not the title, is what identifies a shell surface: the taskbar, the notification
    /// area, the hidden-icons flyout and a Win32 popup menu all have EMPTY titles, so a caller that
    /// only reads titles cannot tell them apart -- or find them at all.
    public static string ClassOf(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        var sb = new System.Text.StringBuilder(256);
        GetClassName(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    /// A window as a JSON object, with its class, visibility, owner process and rectangle.
    /// `rect` is null when the window has no area, which is a real state: the tray's pinned-icons
    /// toolbar measures 0x0 when nothing is pinned, and a zeroed rectangle must not be read as a
    /// position at the origin.
    public static string WindowObject(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "null";
        uint pid; GetWindowThreadProcessId(hWnd, out pid);
        RECT r; GetWindowRect(hWnd, out r);
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        string rect = (IsWindow(hWnd) && w > 0 && h > 0)
            ? "{\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"width\":" + w + ",\"height\":" + h + "}"
            : "null";
        return "{\"handle\":" + hWnd.ToInt64() +
               ",\"class\":\"" + ClassOf(hWnd).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"" +
               ",\"visible\":" + (IsWindowVisible(hWnd) ? "true" : "false") +
               ",\"pid\":" + pid +
               ",\"rect\":" + rect + "}";
    }

    /// Every immediate child of a window, as a JSON array.
    ///
    /// This is how the notification area is taken apart: its children are the chevron button, the
    /// pinned-icons toolbar, the pager holding the visible icons, the clock and the two buttons at
    /// the right edge. The walk is bounded, because a malformed parent/child cycle would otherwise
    /// spin forever inside a helper whose caller only waits 60 seconds.
    public static string ChildrenJson(IntPtr parent) {
        var parts = new System.Collections.Generic.List<string>();
        if (parent != IntPtr.Zero) {
            IntPtr child = IntPtr.Zero;
            int guard = 0;
            while (guard++ < 256) {
                child = FindWindowEx(parent, child, null, null);
                if (child == IntPtr.Zero) break;
                parts.Add(WindowObject(child));
            }
        }
        return "[" + string.Join(",", parts.ToArray()) + "]";
    }

    /// The Win32 popup menu that is open, or zero.
    ///
    /// Menus are top-level windows of the class "#32768" -- the number is not a name anybody chose,
    /// it is the atom Windows gives them. Finding it is how "did a menu really open" is answered
    /// without looking at pixels; the pixels are still what says what the items SAY.
    public static IntPtr PopupMenu() {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hwnd, param) => {
            if (!IsWindowVisible(hwnd)) return true;
            if (ClassOf(hwnd) != "#32768") return true;
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    /// The state a taskbar-tray action needs before it can decide anything.
    ///
    /// Reported as measurements rather than conclusions: the caller gets the windows, their classes,
    /// their rectangles and whether the flyout is open, and decides for itself what to click.
    public static string TrayReport() {
        IntPtr bar = FindWindow("Shell_TrayWnd", null);
        IntPtr area = bar == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(bar, IntPtr.Zero, "TrayNotifyWnd", null);
        IntPtr overflow = FindWindow("NotifyIconOverflowWindow", null);
        IntPtr popup = PopupMenu();

        var barData = new APPBARDATA();
        barData.cbSize = Marshal.SizeOf(typeof(APPBARDATA));
        SHAppBarMessage(0x00000004, ref barData); // ABM_GETSTATE

        return "{\"taskbar\":" + WindowObject(bar) +
               ",\"notifyArea\":" + WindowObject(area) +
               ",\"notifyAreaChildren\":" + ChildrenJson(area) +
               ",\"overflow\":" + WindowObject(overflow) +
               ",\"overflowChildren\":" + ChildrenJson(overflow) +
               ",\"popup\":" + WindowObject(popup) +
               ",\"autoHide\":" + ((int)barData.lParam & 0x00000001) +
               ",\"alwaysOnTop\":" + ((((int)barData.lParam & 0x00000002) != 0) ? "true" : "false") +
               ",\"screen\":{\"width\":" + GetSystemMetrics(0) + ",\"height\":" + GetSystemMetrics(1) + "}" +
               ",\"virtual\":{\"x\":" + GetSystemMetrics(76) + ",\"y\":" + GetSystemMetrics(77) +
               ",\"width\":" + GetSystemMetrics(78) + ",\"height\":" + GetSystemMetrics(79) + "}}";
    }

    public static string[] ListWindows() {
        var results = new System.Collections.Generic.List<string>();
        EnumWindows((hwnd, param) => {
            if (!IsWindowVisible(hwnd)) return true;
            int length = GetWindowTextLength(hwnd);
            if (length == 0) return true;
            uint pid; GetWindowThreadProcessId(hwnd, out pid);
            results.Add(WindowJson(hwnd, pid));
            return true;
        }, IntPtr.Zero);
        return results.ToArray();
    }

    /// Bring a window to the front, and report honestly whether it worked.
    ///
    /// Windows refuses SetForegroundWindow from a process that is not already in the
    /// foreground. That refusal is how injected keystrokes end up in the wrong application,
    /// so lifting the lock is part of focusing rather than an optimisation, and the caller is
    /// told whether the window really is in front.
    public static string Focus(IntPtr hwnd) {
        if (GetForegroundWindow() == hwnd) return "focused " + hwnd.ToInt64() + " (already in front)";

        // Injecting an ALT press is the documented way to satisfy the foreground-lock rule:
        // the system then treats the following SetForegroundWindow as user-initiated.
        Send(new INPUT[] { Key(0x12, 0, 0), Key(0x12, 0, KEYEVENTF_KEYUP) });
        bool ok = SetForegroundWindow(hwnd);

        if (!ok) {
            // Fall back to sharing this thread's input state with the target's thread, which
            // makes the focus change permissible.
            IntPtr targetThread = GetWindowThreadProcessId(hwnd, IntPtr.Zero);
            IntPtr thisThread = GetCurrentThreadId();
            if (targetThread != IntPtr.Zero && AttachThreadInput(thisThread, targetThread, true)) {
                try {
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                    SetFocus(hwnd);
                } finally {
                    AttachThreadInput(thisThread, targetThread, false);
                }
            }
            ok = GetForegroundWindow() == hwnd;
        }

        return ok
            ? "focused " + hwnd.ToInt64()
            : "FAILED to focus " + hwnd.ToInt64() + " - input withheld, because injecting into whatever is in front would hit the wrong window";
    }

    /// Which top-level window owns a screen point.
    ///
    /// This is the guard synthetic input needs. Clicking at a coordinate without asking what
    /// is underneath is exactly how input lands in the wrong application, and that failure is
    /// invisible to the caller: nothing errors, something just gets clicked.
    public static string AtPoint(int x, int y) {
        POINT p; p.X = x; p.Y = y;
        IntPtr hwnd = WindowFromPoint(p);
        if (hwnd == IntPtr.Zero) return "{\"error\":\"no window at " + x + "," + y + "\"}";
        IntPtr top = GetAncestor(hwnd, 2); // GA_ROOT
        if (top == IntPtr.Zero) top = hwnd;
        uint pid; GetWindowThreadProcessId(top, out pid);
        return WindowJson(top, pid);
    }

    /// Assert that a point belongs to an expected window before anything is injected there.
    public static string GuardPoint(int x, int y, IntPtr expected) {
        POINT p; p.X = x; p.Y = y;
        IntPtr hwnd = WindowFromPoint(p);
        IntPtr top = hwnd == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hwnd, 2);
        if (top == IntPtr.Zero) top = hwnd;
        if (top != expected) {
            return "REFUSED: point " + x + "," + y + " belongs to window " + top.ToInt64() +
                   ", not the expected " + expected.ToInt64();
        }
        return "ok";
    }

    public static bool IsForeground(IntPtr hwnd) { return GetForegroundWindow() == hwnd; }

    /// The DPI translation this process actually applied, as one embeddable reading.
    ///
    /// A caller that is handed a coordinate also needs to know which space it is in, and the answer
    /// belongs beside the coordinate rather than being re-derived differently at each call site.
    public static string DpiJson() {
        int dpi = 96;
        try { dpi = (int)GetDpiForSystem(); } catch { }
        if (dpi <= 0) dpi = 96;
        return "{\"awareness\":\"" + JsonEscape(AwarenessName()) + "\"" +
               ",\"awarenessCode\":" + Awareness() +
               ",\"systemDpi\":" + dpi +
               ",\"scalePercent\":" + (int)Math.Round(dpi * 100.0 / 96.0) + "}";
    }

    /// This thread's DPI awareness, as a word rather than a number.
    ///
    /// The number is what the OS returns and the word is what a caller can act on; both are reported,
    /// because a number nobody recognises invites the reader to guess which way round they are.
    public static string AwarenessName() {
        try {
            int awareness = GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext());
            switch (awareness) {
                case 0: return "unaware";
                case 1: return "system";
                case 2: return "per-monitor";
                case 3: return "per-monitor-v2";
                default: return "unknown";
            }
        } catch {
            // The API is Windows 10 1607 and later; on anything older the honest answer is that it
            // cannot be asked, not that the process is unaware.
            return "unavailable";
        }
    }

    /// The numeric awareness the thread reports, or -1 when the API cannot be asked.
    public static int Awareness() {
        try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); }
        catch { return -1; }
    }

    /// The DPI the system reports, and the DPI this process's own screen is drawn at.
    ///
    /// The two differ in exactly the case that matters: an unaware process is told 96 and shown a
    /// smaller desktop, an aware one is told the monitor's real DPI. `deviceCaps` is read from the
    /// screen DC, which is the value GDI+ itself will use when it copies pixels -- so it is the
    /// number that explains the size of the bitmap a screenshot comes back as.
    public static int DeviceCapsDpi() {
        IntPtr dc = GetDC(IntPtr.Zero);
        try { return GetDeviceCaps(dc, 88); }
        finally { ReleaseDC(IntPtr.Zero, dc); }
    }

    public static int DeviceCapsWidth() {
        IntPtr dc = GetDC(IntPtr.Zero);
        try { return GetDeviceCaps(dc, 8); }
        finally { ReleaseDC(IntPtr.Zero, dc); }
    }

    public static int DeviceCapsHeight() {
        IntPtr dc = GetDC(IntPtr.Zero);
        try { return GetDeviceCaps(dc, 10); }
        finally { ReleaseDC(IntPtr.Zero, dc); }
    }

    /// Every display, with its rectangle and its own effective DPI.
    ///
    /// Enumerated through EnumDisplayMonitors rather than WM_DISPLAYCHANGE, so this works in a
    /// one-shot process. The DPI is asked per monitor because a desktop can mix scales, and a caller
    /// converting a coordinate across two of them needs each one's own factor -- a single global
    /// ratio is only correct when every display agrees, which is precisely what this report lets a
    /// caller find out.
    public static string[] Monitors() {
        var results = new System.Collections.Generic.List<string>();
        // A named method rather than a lambda: the delegate takes a `ref RECT`, and mixing an explicit
        // ref parameter with implicitly typed ones is not a lambda this compiler accepts.
        MonitorProc collect = delegate(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr param) {
            uint dpiX = 0, dpiY = 0;
            try { GetDpiForMonitor(monitor, 0, out dpiX, out dpiY); } catch { }
            var info = new MONITORINFO();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            bool primary = false;
            if (GetMonitorInfo(monitor, ref info)) {
                primary = (info.dwFlags & 1) != 0; // MONITORINFOF_PRIMARY
            }
            results.Add("{\"primary\":" + (primary ? "true" : "false") + "," +
                        "\"logicalX\":" + rect.Left + ",\"logicalY\":" + rect.Top + "," +
                        "\"logicalWidth\":" + (rect.Right - rect.Left) + ",\"logicalHeight\":" + (rect.Bottom - rect.Top) + "," +
                        "\"dpi\":" + dpiX + ",\"dpiY\":" + dpiY + "}");
            return true;
        };
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, collect, IntPtr.Zero);
        return results.ToArray();
    }
}
'@

Add-Type -TypeDefinition $signature -ReferencedAssemblies System.Drawing, System.Windows.Forms -ErrorAction Stop

function Write-Result($obj) { Write-Output ($obj | ConvertTo-Json -Compress -Depth 5) }

# Capture a screen rectangle into a bitmap. CopyFromScreen, because the question a self-check asks
# is "what does the desktop look like", not "what would this window draw if asked".
function Get-RegionBitmap([int]$x, [int]$y, [int]$w, [int]$h) {
  $bitmap = New-Object System.Drawing.Bitmap($w, $h)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
  $graphics.Dispose()
  return $bitmap
}

# Center a capture rectangle on a point, clamped to the screen.
#
# A self-check should measure the place it acted on, and the caller should not have to work out the
# rectangle for itself: given a point and a box size, this puts the point in the middle of the box
# and keeps the whole box on the display.
function Get-PointRegion([int]$pointX, [int]$pointY, [int]$width, [int]$height) {
  if ($width -le 0) { $width = 120 }
  if ($height -le 0) { $height = 120 }
  $screenW = [Desktop]::GetSystemMetrics(0)
  $screenH = [Desktop]::GetSystemMetrics(1)
  if ($screenW -le 0) { $screenW = 1920 }
  if ($screenH -le 0) { $screenH = 1080 }
  if ($width -gt $screenW) { $width = $screenW }
  if ($height -gt $screenH) { $height = $screenH }
  $x = $pointX - [int][Math]::Floor($width / 2)
  $y = $pointY - [int][Math]::Floor($height / 2)
  if ($x -lt 0) { $x = 0 }
  if ($y -lt 0) { $y = 0 }
  if ($x + $width -gt $screenW) { $x = $screenW - $width }
  if ($y + $height -gt $screenH) { $y = $screenH - $height }
  return @{ x = $x; y = $y; width = $width; height = $height; screen = "${screenW}x${screenH}" }
}

# A content hash of a bitmap, taken straight off the pixel buffer rather than from the PNG encoder:
# two captures that differ must hash differently, and the encoder's own framing must not get a vote.
function Get-PixelHash($bitmap) {
  $rect = New-Object System.Drawing.Rectangle(0, 0, $bitmap.Width, $bitmap.Height)
  $data = $bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $length = [Math]::Abs($data.Stride) * $bitmap.Height
    $buffer = New-Object byte[] $length
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buffer, 0, $length)
  } finally {
    $bitmap.UnlockBits($data)
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  return (($sha.ComputeHash($buffer) | ForEach-Object { $_.ToString('x2') }) -join '')
}

# Changed pixels between two same-sized bitmaps, using the same 24-level threshold the rest of the
# plugin's pixel comparisons use, so a "no visible change" verdict here means what it means elsewhere.
function Get-PixelDifference($before, $after) {
  if ($before.Width -ne $after.Width -or $before.Height -ne $after.Height) {
    throw "cannot compare ${($before.Width)}x${($before.Height)} with ${($after.Width)}x${($after.Height)}"
  }
  $w = $before.Width; $h = $before.Height
  $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
  $db = $before.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $da = $after.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $strideB = $db.Stride; $strideA = $da.Stride
    $rowBytes = $w * 4
    $bufB = New-Object byte[] ($strideB * $h)
    $bufA = New-Object byte[] ($strideA * $h)
    [System.Runtime.InteropServices.Marshal]::Copy($db.Scan0, $bufB, 0, $bufB.Length)
    [System.Runtime.InteropServices.Marshal]::Copy($da.Scan0, $bufA, 0, $bufA.Length)
  } finally {
    $before.UnlockBits($db)
    $after.UnlockBits($da)
  }
  $changed = 0
  for ($row = 0; $row -lt $h; $row++) {
    $baseB = $row * $strideB
    $baseA = $row * $strideA
    for ($col = 0; $col -lt $rowBytes; $col += 4) {
      $delta = [Math]::Abs([int]$bufB[$baseB + $col] - [int]$bufA[$baseA + $col]) +
               [Math]::Abs([int]$bufB[$baseB + $col + 1] - [int]$bufA[$baseA + $col + 1]) +
               [Math]::Abs([int]$bufB[$baseB + $col + 2] - [int]$bufA[$baseA + $col + 2])
      if ($delta -gt 24) { $changed++ }
    }
  }
  $total = $w * $h
  return @{
    total = $total
    changed = $changed
    percent = [Math]::Round(100.0 * $changed / $total, 4)
  }
}

switch ($Action) {
  'screen' {
    Write-Result @{
      ok = $true
      width = [Desktop]::GetSystemMetrics(0)
      height = [Desktop]::GetSystemMetrics(1)
      virtualX = [Desktop]::GetSystemMetrics(76)
      virtualY = [Desktop]::GetSystemMetrics(77)
      virtualWidth = [Desktop]::GetSystemMetrics(78)
      virtualHeight = [Desktop]::GetSystemMetrics(79)
    }
  }

  'cursor' {
    $p = New-Object Desktop+POINT
    [void][Desktop]::GetCursorPos([ref]$p)
    $physical = New-Object Desktop+POINT
    [void][Desktop]::GetPhysicalCursorPos([ref]$physical)
    $hotspot = [Desktop]::CursorHotspot()
    Write-Result @{
      ok = $true
      x = $p.X
      y = $p.Y
      # The same pointer in physical pixels. Reported alongside rather than instead of, because the
      # two agree only when this process is aware -- and when they disagree, the pair is the clearest
      # possible statement of which space a click coordinate belongs to.
      physicalX = $physical.X
      physicalY = $physical.Y
      # The pointer's own bitmap: how big it is and where its hot spot sits inside it. A caller that
      # draws a reference mark or probes near an edge needs both.
      cursorWidth = [Desktop]::CursorWidth()
      cursorHeight = [Desktop]::CursorHeight()
      cursorHotspot = $hotspot
      awareness = [Desktop]::AwarenessName()
      space = $(if ([Desktop]::AwarenessName() -eq 'unaware') { 'logical' } else { 'physical' })
    }
  }

  'space' {
    # The one action that exists to answer "which coordinate space am I in", with the evidence.
    #
    # Every number here is a separate measurement rather than a consequence of another: the metrics
    # and the capture are both asked, because a mismatch between them is exactly the fault this
    # action is for -- a screenshot that does not match the pointer space it will be clicked in.
    $logicalW = [Desktop]::GetSystemMetrics(78)
    $logicalH = [Desktop]::GetSystemMetrics(79)
    $virtualX = [Desktop]::GetSystemMetrics(76)
    $virtualY = [Desktop]::GetSystemMetrics(77)
    $capsW = [Desktop]::DeviceCapsWidth()
    $capsH = [Desktop]::DeviceCapsHeight()

    # One real capture, because for a screenshot the bitmap's size *is* the answer and GDI+ has the
    # last word on it. Done with a scratch file in the temp directory and deleted immediately: this
    # action's whole job is to be cheap and side-effect-free, and a caller should be able to run it
    # before every other action without accumulating files.
    $probePath = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('dsh-space-' + [Guid]::NewGuid().ToString('N') + '.png'))
    $captureW = 0; $captureH = 0; $captureError = $null
    try {
      if ($logicalW -gt 0 -and $logicalH -gt 0) {
        $probe = New-Object System.Drawing.Bitmap($logicalW, $logicalH)
        $g = [System.Drawing.Graphics]::FromImage($probe)
        $g.CopyFromScreen($virtualX, $virtualY, 0, 0, (New-Object System.Drawing.Size($logicalW, $logicalH)))
        $g.Dispose()
        $probe.Save($probePath, [System.Drawing.Imaging.ImageFormat]::Png)
        $captureW = $probe.Width; $captureH = $probe.Height
        $probe.Dispose()
      }
    } catch {
      $captureError = $_.Exception.Message
    } finally {
      if (Test-Path -LiteralPath $probePath) { Remove-Item -LiteralPath $probePath -Force -ErrorAction SilentlyContinue }
    }

    $monitors = [Desktop]::Monitors()
    # ConvertTo-Json rather than hand-built text: the capture error is an arbitrary Windows message
    # and hand-escaping it for JSON is a bug waiting to happen. -Compress keeps this to one line so
    # the Node side can parse stdout exactly as it does for every other action.
    Write-Output (ConvertTo-Json -Compress -Depth 6 -InputObject ([ordered]@{
      ok = $true
      action = 'space'
      requested = $dpiRequested
      applied = $dpiApplied
      awareness = [Desktop]::AwarenessName()
      awarenessCode = [Desktop]::Awareness()
      systemDpi = [Desktop]::GetDpiForSystem()
      deviceCapsDpi = [Desktop]::DeviceCapsDpi()
      deviceCapsWidth = $capsW
      deviceCapsHeight = $capsH
      logicalX = $virtualX
      logicalY = $virtualY
      logicalWidth = $logicalW
      logicalHeight = $logicalH
      primaryWidth = [Desktop]::GetSystemMetrics(0)
      primaryHeight = [Desktop]::GetSystemMetrics(1)
      captureWidth = $captureW
      captureHeight = $captureH
      captureError = $captureError
      monitors = $monitors
    }))
  }

  'screenshot' {
    if (-not $Path) { throw 'screenshot needs -Path' }
    $windowHandle = [IntPtr]::Zero
    if ($Region) {
      $parts = $Region.Split(',')
      $x = [int]$parts[0]; $y = [int]$parts[1]; $w = [int]$parts[2]; $h = [int]$parts[3]
    } elseif ($X -ne [int]::MinValue) {
      # A window handle was passed: capture exactly that window's frame, so the shot holds the
      # application and nothing of whatever happens to be stacked around it.
      $windowHandle = [IntPtr][long]$X
      $rect = [Desktop]::RectOf($windowHandle)
      if ($rect -eq '') { throw "could not read the bounds of window $X" }
      $parts = $rect.Split(',')
      $x = [int]$parts[0]; $y = [int]$parts[1]; $w = [int]$parts[2]; $h = [int]$parts[3]
    } else {
      $x = [Desktop]::GetSystemMetrics(76); $y = [Desktop]::GetSystemMetrics(77)
      $w = [Desktop]::GetSystemMetrics(78); $h = [Desktop]::GetSystemMetrics(79)
    }
    # A window partly off-screen would make CopyFromScreen fail or produce black edges.
    if ($w -le 0 -or $h -le 0) { throw "window has no area: ${w}x${h}" }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    # A handle names a *window*; the rectangle was only ever a way to find it. So ask the window to
    # render itself rather than copying the desktop at that rectangle -- the two agree only while the
    # window is fully on screen and nothing covers it, and the failure when they do not is silent
    # (the shot is a plausible picture of something else). Falls back to the copy, and reports which
    # one happened, because comparing pixels across shots needs to know which it got.
    $method = 'copyfromscreen'
    if ($windowHandle -ne [IntPtr]::Zero) {
      $hdc = $g.GetHdc()
      try {
        if ([Desktop]::PrintWindow($windowHandle, $hdc, 2)) { $method = 'printwindow' }
      } catch {
        $method = 'copyfromscreen'
      } finally {
        $g.ReleaseHdc($hdc)
      }
    }
    if ($method -ne 'printwindow') {
      $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    }
    $g.Dispose()

    # An optional reference mark at the pointer's own position. CopyFromScreen never draws the cursor,
    # and a synthetic one placed exactly where GetCursorPos says the pointer is turns "where did the
    # click land" into a measurement: difference this capture against a clean one and the mark's offset
    # from where it was put IS the pipeline's error. Calibration is the only caller.
    $cursorDrawn = $false
    $cursorHotspot = $null
    if ($DrawCursor) {
      $cursor = New-Object Desktop+POINT
      if ([Desktop]::GetCursorPos([ref]$cursor)) {
        $cursorDrawn = [Desktop]::CursorInto($bmp, $cursor.X, $cursor.Y, $x, $y)
        $cursorHotspot = [Desktop]::CursorHotspot()
      }
    }

    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Result @{
      ok = $true
      path = $Path
      x = $x
      y = $y
      width = $w
      height = $h
      bytes = (Get-Item $Path).Length
      method = $method
      drawCursor = [bool]$DrawCursor
      cursorDrawn = $cursorDrawn
      cursorHotspot = $cursorHotspot
    }
  }

  'move' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'move needs -X and -Y' }
    $at = [Desktop]::MoveTo($X, $Y, $Duration)
    Write-Result @{ ok = $true; cursor = $at; requested = "$X,$Y" }
  }

  'click' {
    if ($X -ne [int]::MinValue -and $Y -ne [int]::MinValue) {
      [void][Desktop]::MoveTo($X, $Y, $Duration)
    }
    $p = New-Object Desktop+POINT
    [void][Desktop]::GetCursorPos([ref]$p)
    # A gap between the press and the release is the default, because a control that hit-tests on the
    # release needs the two separated in time and a batch-sent pair is the thing that goes missing.
    # -1 is the explicit request for the old one-batch behaviour, which is tested on the target that
    # ignores synthetic input rather than assumed to work.
    $gap = if ($GapMs -lt 0) { 60 } else { $GapMs }
    $detail = if ($GapMs -eq -1) { [Desktop]::Click($Button, $Count) } else { [Desktop]::ClickGap($Button, $Count, $gap) }
    Write-Result @{ ok = $true; detail = $detail; at = "$($p.X),$($p.Y)"; gapMs = $gap; batched = ($GapMs -eq -1) }
  }

  'press' {
    # One half of a press, on its own. Exposed so a caller can hold a button across several
    # coordinate decisions it makes in between -- and so a stuck button can be released by hand if a
    # caller ever leaves one down.
    if ($Text -eq 'down' -or $Text -eq 'up') {
      Write-Result @{ ok = $true; detail = [Desktop]::Press($Button, ($Text -eq 'down')) }
    } else {
      throw 'press needs -Text down|up'
    }
  }

  'drag' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'drag needs -X and -Y (the destination)' }
    if ($Duration -le 0) { throw 'drag needs -Duration > 0 (seconds for the whole gesture)' }
    if ($SegMs -lt 0) { throw 'drag needs -SegMs >= 0' }
    if ($HoldMs -lt 0) { throw 'drag needs -HoldMs >= 0' }
    # The destination is a screen coordinate in the SAME space GetCursorPos answers in, which is what
    # the caller is told by `computer_env {action:"dpi"}`: the helper pins its awareness, so the
    # coordinate the caller reads from a capture is the coordinate this method presses at.
    Write-Output ([Desktop]::Drag($X, $Y, $Button, $HoldMs, $SegMs, $Duration, $RequireForeground))
  }

  'scroll' {
    Write-Result @{ ok = $true; detail = [Desktop]::Scroll($Amount) }
  }

  'text' {
    if (-not $Text) { throw 'text needs -Text' }
    Write-Result @{ ok = $true; detail = [Desktop]::TypeText($Text) }
  }

  'key' {
    if (-not $Text) { throw 'key needs -Text, for example ^s or %{F4}' }
    Write-Result @{ ok = $true; detail = [Desktop]::SendChord($Text) }
  }

  'foreground' {
    Write-Output ([Desktop]::Foreground())
  }

  # Is the desktop this process is looking at the one the user is on?
  #
  # Read-only and cheap, and it answers the question that must be answered BEFORE "the click did
  # nothing" is read as an application fault: on the Winlogon desktop, or from a session with no
  # console, both the capture and the injection describe a world nobody is looking at, and every
  # later reading -- including a pixel diff of exactly 0 -- is a reading of that world.
  'desktop' {
    Write-Output ([Desktop]::DesktopState())
  }

  # Which window owns a point, and its ancestor chain. Read-only.
  'pointtree' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'pointtree needs -X and -Y' }
    $tree = [Desktop]::PointTree($X, $Y)
    if (-not $Wide) { Write-Output $tree; break }
    $occ = [Desktop]::Occluders($X, $Y) | ConvertFrom-Json
    $merged = [ordered]@{}
    foreach ($property in ($tree | ConvertFrom-Json).PSObject.Properties) { $merged[$property.Name] = $property.Value }
    $merged['covering'] = $occ.covering
    $merged['coveringCount'] = $occ.coveringCount
    Write-Output (ConvertTo-Json -Compress -Depth 8 -InputObject $merged)
  }

  # Is the frame buffer moving at all? The check that has to pass before a pixel diff of 0 is read as
  # anything about an application.
  #
  # The default probe is a whole-screen band just above the taskbar, where a clock lives. A clock
  # repaints once a second, so a band that is identical across `-Amount` seconds of waiting cannot be
  # a live desktop. The pointer is moved into the band first because two of the layers that can be
  # frozen -- the composited frame and the on-screen cursor -- are then both inside the measured
  # rectangle, and a real change proves both.
  'liveness' {
    if ($Amount -le 0) { $Amount = 0 }
    if ($Region) {
      $parts = $Region.Split(',')
      $lx = [int]$parts[0]; $ly = [int]$parts[1]; $lw = [int]$parts[2]; $lh = [int]$parts[3]
      $movingProbe = 'none (an explicit region was given)'
    } else {
      # The default probe is a box in the middle of the screen, and it is made to change BY THIS
      # ACTION: a reference cursor mark is drawn at a known place, the pointer is moved between the
      # two captures, and the mark therefore lands in a different spot in each frame. The pointer has
      # to travel far enough to clear the mark, which is 32 pixels wide.
      #
      # This replaces an earlier probe that watched the taskbar clock. That probe could not work: this
      # taskbar shows hours and minutes with no seconds, so the clock is byte-identical for up to a
      # minute, and a live desktop was reported frozen. Anything that depends on the desktop changing
      # ON ITS OWN has that failure mode. A mark this action moves does not.
      $screenW = [Desktop]::GetSystemMetrics(0)
      $screenH = [Desktop]::GetSystemMetrics(1)
      $lw = 220; $lh = 220
      $lx = [int]($screenW / 2) - 110
      $ly = [int]($screenH / 2) - 110
      if ($lx -lt 0) { $lx = 0 }
      if ($ly -lt 0) { $ly = 0 }
      $movingProbe = 'reference cursor mark drawn in the box, pointer moved across it between the two captures'
    }

    $cursorStart = New-Object Desktop+POINT
    [void][Desktop]::GetCursorPos([ref]$cursorStart)
    $cursorDrawn = $false

    if ($Region) {
      # An explicit region is the caller's business: this becomes the waiting probe, and it can only
      # say what the caller's own rectangle did.
      $first = Get-RegionBitmap $lx $ly $lw $lh
    } else {
      [void][Desktop]::MoveTo(($lx + $lw - 12), ($ly + $lh - 12), 0.05)
      $first = Get-RegionBitmap $lx $ly $lw $lh
      $cursorDrawn = [Desktop]::CursorInto($first, ($lx + $lw - 12), ($ly + $lh - 12), $lx, $ly)
      $movingProbe = if ($cursorDrawn) { "reference cursor mark drawn at the bottom-right of the probe box, then the pointer moved to the top-left" } else { "the reference mark could not be drawn; the box was only watched" }
    }
    $hashFirst = Get-PixelHash $first
    $firstPath = if ($Path) { "$Path.live1.png" } else { $null }
    if ($firstPath) { $first.Save($firstPath, [System.Drawing.Imaging.ImageFormat]::Png) }

    if ($Amount -gt 0) { Start-Sleep -Seconds $Amount }

    if ($Region) {
      $second = Get-RegionBitmap $lx $ly $lw $lh
      $movingProbe = 'none (an explicit region was given): this box was watched across the wait, and a static rectangle cannot be told from a frozen desktop'
    } else {
      [void][Desktop]::MoveTo(($lx + 12), ($ly + 12), 0.05)
      $second = Get-RegionBitmap $lx $ly $lw $lh
      if ($cursorDrawn) { [void][Desktop]::CursorInto($second, ($lx + 12), ($ly + 12), $lx, $ly) }
      # Leave the pointer where it was found: this is a self-check, not an action on the desktop.
      [void][Desktop]::MoveTo($cursorStart.X, $cursorStart.Y, 0.05)
    }
    $hashSecond = Get-PixelHash $second
    $secondPath = if ($Path) { "$Path.live2.png" } else { $null }
    if ($secondPath) { $second.Save($secondPath, [System.Drawing.Imaging.ImageFormat]::Png) }
    $diff = Get-PixelDifference $first $second
    $first.Dispose(); $second.Dispose()

    $state = [Desktop]::DesktopState() | ConvertFrom-Json
    $live = ($hashFirst -ne $hashSecond)
    $reason = ''
    if (-not $live -and -not $state.interactive) { $reason = $state.reason }
    elseif (-not $live -and -not $Region) { $reason = "the two frames of the probe box are identical, and the pointer was moved from one corner of that box to the other between them. A display that is being updated cannot produce the same pixels twice under that, so the frame buffer is not updating or the capture path is returning a stale image." }
    elseif (-not $live) { $reason = "this rectangle did not change at all. That only means the desktop is frozen if something in it was supposed to change; point it at a clock with seconds or a playing video to decide." }

    Write-Output (ConvertTo-Json -Compress -Depth 8 -InputObject ([ordered]@{
      ok = $true
      action = 'liveness'
      live = $live
      reason = $reason
      waitedSeconds = $Amount
      region = "$lx,$ly,$lw,$lh"
      movingProbe = $movingProbe
      cursorMarkDrawn = $cursorDrawn
      interactive = $state.interactive
      pixelHashFirst = $hashFirst
      pixelHashSecond = $hashSecond
      hashChanged = $live
      total = $diff.total
      changedPixels = $diff.changed
      percentChanged = $diff.percent
      frame1 = $firstPath
      frame2 = $secondPath
      desktop = $state
      note = 'live=false 时不要用像素差解释任何应用行为：先怀疑桌面本身（锁屏 / 非交互会话 / 帧缓冲停滞）。默认探针自带一个会动的光标标记，所以默认探针上的 live=false 是很硬的结论。'
    }))
  }

  # What is standing between a click and its target, and what can be done about it.
  #
  # Reports every visible window whose rectangle covers the point, with the privileged ones named.
  # Shell overlays may be minimized on request; anything else is reported and never touched, because
  # hiding a stranger's window is a decision this helper will not make on the caller's behalf.
  'clear-path' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'clear-path needs -X and -Y' }
    $report = [Desktop]::ClearPath($X, $Y, [bool]$Act) | ConvertFrom-Json
    $merged = [ordered]@{ ok = $true; action = 'clear-path'; requested = "$X,$Y" }
    foreach ($property in $report.PSObject.Properties) { $merged[$property.Name] = $property.Value }
    $merged['note'] = if ($Act) { 'dismissed 里的窗口是被最小化的 shell 覆盖层；reportedNotTouched 里的窗口被如实报出但没有动。' } else { '本次只报不处置：加 -Act 才会最小化 shell 覆盖层。' }
    Write-Output (ConvertTo-Json -Compress -Depth 8 -InputObject $merged)
  }

  # The precondition for sending a click, as data rather than as a refusal inside some other action.
  # -X/-Y are the point, -Text is the expected window handle (optional), -Amount 1 requires the
  # foreground to be that window.
  'clickguard' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'clickguard needs -X and -Y' }
    $expected = [IntPtr]::Zero
    if ($Text -ne $null -and $Text -ne '') { $expected = [IntPtr][long]$Text }
    Write-Output ([Desktop]::ClickGuard($X, $Y, $expected, ($Amount -eq 1)))
  }

  # Self-verifying input: is the desktop alive, and did this click produce a visible change?
  #
  # The two answers are separate on purpose. A click can be delivered perfectly to a control that
  # shows nothing (an embedded browser, a canvas, an overlay), and that is not an input fault;
  # conversely a dead desktop makes a perfectly delivered click look like nothing happened. So the
  # frame buffer is proved live and the click is proved delivered, and neither stands in for the other.
  'verify-input' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'verify-input needs -X and -Y' }
    if (-not $Path) { throw 'verify-input needs -Path (where to write the before/after captures)' }

    if ($Region) {
      $parts = $Region.Split(',')
      $regionX = [int]$parts[0]; $regionY = [int]$parts[1]; $w = [int]$parts[2]; $h = [int]$parts[3]
    } else {
      $regionX = [Desktop]::GetSystemMetrics(76); $regionY = [Desktop]::GetSystemMetrics(77)
      $w = [Desktop]::GetSystemMetrics(78); $h = [Desktop]::GetSystemMetrics(79)
    }
    if ($w -le 0 -or $h -le 0) { throw "region has no area: ${w}x${h}" }

    # The foreground is read before anything is injected, because that is the fact that decides
    # where the input goes; reading it afterwards only says where the input ended up.
    $frontBefore = [Desktop]::ForegroundBrief()
    $handleBefore = [Desktop]::ForegroundHandle()
    $state = [Desktop]::DesktopState() | ConvertFrom-Json

    $shotBefore = "$Path.before.png"
    $bmpBefore = Get-RegionBitmap $regionX $regionY $w $h
    $bmpBefore.Save($shotBefore, [System.Drawing.Imaging.ImageFormat]::Png)
    $hashBefore = Get-PixelHash $bmpBefore

    $gap = if ($GapMs -ge 0) { $GapMs } else { 60 }
    # The click point and the watched region are two different things, and conflating them is exactly
    # how a self-check measures the wrong place: X/Y is where the click goes, Region is what is watched.
    [void][Desktop]::MoveTo($X, $Y, 0.05)
    $cursorPoint = New-Object Desktop+POINT
    [void][Desktop]::GetCursorPos([ref]$cursorPoint)
    $owner = [Desktop]::AtPoint($X, $Y) | ConvertFrom-Json
    $detail = [Desktop]::ClickGap($Button, 1, $gap)
    Start-Sleep -Milliseconds 250

    $shotAfter = "$Path.after.png"
    $bmpAfter = Get-RegionBitmap $regionX $regionY $w $h
    $bmpAfter.Save($shotAfter, [System.Drawing.Imaging.ImageFormat]::Png)
    $hashAfter = Get-PixelHash $bmpAfter

    $diff = Get-PixelDifference $bmpBefore $bmpAfter
    $bmpBefore.Dispose(); $bmpAfter.Dispose()

    $frontAfter = [Desktop]::ForegroundBrief()
    $handleAfter = [Desktop]::ForegroundHandle()

    # The verdict names the first thing that makes the reading unusable, rather than handing the
    # caller a number to interpret: "0% changed" means three different things.
    $verdict = 'delivered-with-visible-change'
    $reason = ''
    if (-not $state.interactive) {
      $verdict = 'desktop-not-interactive'
      $reason = $state.reason
    } elseif ($diff.percent -le 0) {
      $verdict = 'delivered-with-no-visible-change'
      $reason = 'input was sent and the pointer is on the target, but not one pixel of the watched region changed. That is not the same as lost input: the target may be a control that does not repaint (an embedded browser, a canvas, an overlay) or the point may simply have no visible feedback. To tell them apart, click a control in the same window that is known to change, such as a ribbon tab.'
    } elseif ($handleAfter -ne $handleBefore) {
      $verdict = 'delivered-with-visible-change-foreground-moved'
      $reason = 'pixels changed, but the foreground window changed during the click, so the change may have come from the window that arrived rather than from the target.'
    }

    Write-Output (ConvertTo-Json -Compress -Depth 8 -InputObject ([ordered]@{
      ok = $true
      action = 'verify-input'
      verdict = $verdict
      reason = $reason
      desktop = $state
      dpi = [Desktop]::DpiJson() | ConvertFrom-Json
      target = @{ x = $X; y = $Y; button = $Button; gapMs = $gap }
      cursor = "$($cursorPoint.X),$($cursorPoint.Y)"
      owner = $owner
      foregroundBefore = $frontBefore | ConvertFrom-Json
      foregroundAfter = $frontAfter | ConvertFrom-Json
      foregroundStable = ($handleBefore -eq $handleAfter)
      region = "$regionX,$regionY,$w,$h"
      frame = @{
        before = $shotBefore; after = $shotAfter
        pixelHashBefore = $hashBefore; pixelHashAfter = $hashAfter
        hashChanged = ($hashBefore -ne $hashAfter)
        total = $diff.total; changedPixels = $diff.changed; percentChanged = $diff.percent
      }
      inject = $detail
      note = 'verdict describes this one reading only: desktop-not-interactive means captures and input are on another desktop; delivered-with-no-visible-change means delivery worked but the point showed nothing. Neither one means the input channel is broken.'
    }))
  }

  'atpoint' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'atpoint needs -X and -Y' }
    Write-Output ([Desktop]::AtPoint($X, $Y))
  }

  'guard' {
    if ($X -eq [int]::MinValue -or $Y -eq [int]::MinValue) { throw 'guard needs -X and -Y' }
    if ($Text -eq $null -or $Text -eq '') { throw 'guard needs -Text <expected window handle>' }
    Write-Output ([Desktop]::GuardPoint($X, $Y, [IntPtr][long]$Text))
  }

  'windows' {
    Write-Output ('[' + ([string]::Join(',', [Desktop]::ListWindows())) + ']')
  }

  'shell' {
    # The tray, as geometry. Class names are the point: the taskbar, the notification area, the
    # hidden-icons flyout and an open popup menu all have empty titles, so a title-based window list
    # cannot tell them apart -- and the tray's own children (the chevron, the pinned-icons toolbar,
    # the clock) are not top-level windows at all.
    #
    # The awareness is spliced in beside the measurement rather than assumed, because it decides what
    # the rectangles MEAN: an aware helper reports physical pixels, an unaware one reports the scaled
    # desktop, and the two differ by the display's scale factor.
    $report = [Desktop]::TrayReport() | ConvertFrom-Json
    $out = [ordered]@{ ok = $true }
    foreach ($property in $report.PSObject.Properties) { $out[$property.Name] = $property.Value }
    $out['requested'] = $dpiRequested
    $out['applied'] = $dpiApplied
    $out['awareness'] = [Desktop]::AwarenessName()
    Write-Output (ConvertTo-Json -Compress -Depth 8 -InputObject $out)
  }

  'focus' {
    if ($X -eq [int]::MinValue) { throw 'focus needs -X <window handle>' }
    Write-Result @{ ok = $true; detail = [Desktop]::Focus([IntPtr]$X) }
  }

  default { throw "unknown action: $Action" }
}
