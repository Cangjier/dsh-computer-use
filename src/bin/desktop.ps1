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
  [ValidateSet('default', 'unaware', 'system', 'permonitor', 'permonitorv2')][string]$Dpi = 'default'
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
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const uint KEYEVENTF_SCANCODE = 0x0008;
    const uint MOUSEEVENTF_MOVE = 0x0001;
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
            if (lead == '^') { modifier = 0x11; text = text.Substring(1); }
            else if (lead == '%') { modifier = 0x12; text = text.Substring(1); }
            else if (lead == '+') { modifier = 0x10; text = text.Substring(1); }
            if (text.Length == 0) break;

            var events = new System.Collections.Generic.List<INPUT>();

            // Named key: {ENTER}, {TAB}, {ESC}, {F4}, {DELETE} and friends.
            if (text[0] == '{') {
                int close = text.IndexOf('}');
                if (close < 0) throw new InvalidOperationException("unterminated key name in chord: " + chord);
                string name = text.Substring(1, close - 1).Trim().ToUpperInvariant();
                text = text.Substring(close + 1);
                ushort vk = VirtualKeyFor(name);
                if (modifier != 0) events.Add(Key(modifier, 0, 0));
                events.Add(Key(vk, 0, 0));
                events.Add(Key(vk, 0, KEYEVENTF_KEYUP));
                if (modifier != 0) events.Add(Key(modifier, 0, KEYEVENTF_KEYUP));
                Send(events.ToArray());
                sent.Add(name);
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

            if (needsCtrl) events.Add(Key(0x11, 0, 0));
            if (needsAlt) events.Add(Key(0x12, 0, 0));
            if (needsShift) events.Add(Key(0x10, 0, 0));
            if (modifier != 0) events.Add(Key(modifier, 0, 0));
            events.Add(Key(key, 0, 0));
            events.Add(Key(key, 0, KEYEVENTF_KEYUP));
            if (modifier != 0) events.Add(Key(modifier, 0, KEYEVENTF_KEYUP));
            if (needsShift) events.Add(Key(0x10, 0, KEYEVENTF_KEYUP));
            if (needsAlt) events.Add(Key(0x12, 0, KEYEVENTF_KEYUP));
            if (needsCtrl) events.Add(Key(0x11, 0, KEYEVENTF_KEYUP));
            Send(events.ToArray());
            sent.Add(c.ToString());
        }

        return "sent chord " + chord + " as " + string.Join(" ", sent);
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

    public static string Foreground() {
        IntPtr hwnd = GetForegroundWindow();
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        return WindowJson(hwnd, pid);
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
    $detail = [Desktop]::Click($Button, $Count)
    Write-Result @{ ok = $true; detail = $detail; at = "$($p.X),$($p.Y)" }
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
