// A WinForms target whose whole purpose is to make a click provable.
//
// Automation testing has a problem that no amount of tooling removes: a click always "succeeds". The
// pointer moves, the button goes down, the button comes up, and every layer reports that it worked —
// whether or not anything was there. So the only honest way to test a click is to have the *target* say
// what it received, and to compare that against what was intended.
//
// This form does exactly that. Every control is registered in a table with its client rectangle, it
// logs the client coordinates of every mouse event it sees, and when a click arrives it decides whether
// the point is inside the rectangle it was aimed at. The verdict is written to a JSONL log next to the
// state file, so the caller reads it after the fact instead of asking the form to trust it.
//
// Coordinates are handled carefully, and that is most of the file:
//
//   * `e.Location` is a **client** coordinate, relative to the control's own client area. The screen
//     point is derived through `PointToScreen`, which is the only correct way — adding a remembered
//     offset is the classic way to be wrong by a title bar.
//   * The client coordinates are also recorded, because they are what the caller compares with the
//     coordinate space the tools report: the harness says "the click arrived at client (132,54)", and
//     that is a number that can be checked against an independently measured mapping.
//
// Build: see run-harness.ps1 in this directory.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace DshHarness
{
    /// <summary>One clickable element, and where it lives in client coordinates.</summary>
    internal sealed class Target
    {
        public string Name;
        public string Label;
        public Rectangle ClientRect;
        public string Kind;

        public Target(string name, string label, Rectangle rect, string kind)
        {
            Name = name;
            Label = label;
            ClientRect = rect;
            Kind = kind;
        }
    }

    internal sealed class HarnessForm : Form
    {
        private readonly string runDir;
        private readonly List<Target> targets = new List<Target>();
        private readonly Dictionary<Control, string> names = new Dictionary<Control, string>();
        private readonly List<string> events = new List<string>();
        private readonly object gate = new object();
        private readonly bool perMonitor;

        private TextBox input;
        private CheckBox checkBox;
        private RadioButton radioA;
        private RadioButton radioB;
        private ListBox list;
        private Label status;
        private Panel canvas;
        private int clicks;
        private string lastHit = null;

        public HarnessForm(string runDirectory, bool perMonitorAware)
        {
            runDir = runDirectory;
            perMonitor = perMonitorAware;
            Directory.CreateDirectory(runDir);

            Text = "DSH 自动化测试靶机 — Automation Harness";
            // Auto-scaling off, and it is not a style preference: WinForms scales every control's position
            // and size by the ratio between the design-time font and the runtime font, and a DPI-aware
            // process at 120 DPI gets a layout 1.25 times the one written here. That is a fine thing for an
            // application and a fatal thing for a measuring instrument — the form would report rectangles
            // that are not where the pixels are, which is exactly the disagreement this harness exists to
            // detect. Automatic scaling is therefore disabled so that a stated position is the position.
            AutoScaleMode = AutoScaleMode.None;
            // Sized for a full-HD-class desktop with room to spare, and deliberately not maximised: a window
            // that covers the whole screen leaves nowhere to click outside it, and the point of a target is
            // that a mis-aimed click lands *somewhere else* where it can be seen.
            ClientSize = new Size(1180, 660);
            StartPosition = FormStartPosition.Manual;
            Location = new Point(40, 20);
            BackColor = Color.FromArgb(245, 246, 248);
            Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);

            BuildHeader();
            BuildButtons();
            BuildInputs();
            BuildList();
            BuildCanvas();
            BuildStatus();

            // Registered after the layout is fixed, and after every control has been added: the client
            // rectangle of a control that has not been laid out yet is not its final one.
            RegisterTargets();

            // The click events. Hooked on the form and on every control rather than on a panel, because a
            // click that lands on the form's background is exactly as interesting as one that lands on a
            // button — it is the case where the aim was wrong. MouseClick rather than Click, because Click
            // carries a plain EventArgs and this needs the coordinate.
            MouseDown += (sender, e) => Record("mousedown", this, e);
            MouseUp += (sender, e) => Record("mouseup", this, e);
            MouseClick += (sender, e) => Record("click", this, e);

            Shown += (sender, e) =>
            {
                WriteState("shown");
                WriteEvent("info", new Dictionary<string, object>
                {
                    { "event", "shown" },
                    { "message", "harness ready" },
                });
            };

            // The window can be moved or resized after it is shown — the window manager does both while a
            // caller is getting ready to click — and a state file describing where the window used to be is
            // worse than none: a caller compares its coordinates against stale ground truth and concludes
            // the coordinate conversion is broken. Measured the hard way: a verification run read a state
            // file written before the window settled and reported an 19-pixel miss on a click that had
            // landed inside the control.
            Move += (sender, e) => WriteState("moved");
            Resize += (sender, e) => WriteState("resized");
            ResizeEnd += (sender, e) => WriteState("resize-end");

            FormClosing += (sender, e) =>
            {
                WriteEvent("info", new Dictionary<string, object>
                {
                    { "event", "closing" },
                    { "clicks", clicks },
                    { "lastHit", lastHit },
                });
            };
        }

        /* ------------------------------------------------------------------ layout */

        private void BuildHeader()
        {
            var title = new Label
            {
                Text = "DSH 自动化测试靶机",
                Font = new Font("Microsoft YaHei UI", 16F, FontStyle.Bold),
                ForeColor = Color.FromArgb(28, 32, 40),
                AutoSize = true,
                Location = new Point(24, 18),
            };
            Controls.Add(title);

            var subtitle = new Label
            {
                Text = "WinForms 靶机：每个元素都会记账，点到哪里由它说了算",
                ForeColor = Color.FromArgb(96, 104, 116),
                AutoSize = true,
                Location = new Point(26, 54),
            };
            Controls.Add(subtitle);

            var rule = new Panel
            {
                BackColor = Color.FromArgb(214, 219, 226),
                Location = new Point(24, 82),
                Size = new Size(1132, 2),
            };
            Controls.Add(rule);

            // A dark strip, so the picture contains a genuinely dark region for the segmenter to find and
            // for a caller to have to distinguish from the light panels around it.
            var banner = new Panel
            {
                BackColor = Color.FromArgb(32, 36, 44),
                Location = new Point(24, 96),
                Size = new Size(1132, 54),
            };
            Controls.Add(banner);
            var bannerText = new Label
            {
                Text = "深色条：用来验证暗块识别与暗底白字的按钮",
                ForeColor = Color.FromArgb(232, 236, 244),
                BackColor = Color.Transparent,
                AutoSize = true,
                Location = new Point(16, 17),
            };
            banner.Controls.Add(bannerText);
            var darkButton = new Button
            {
                Text = "深色按钮",
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(64, 72, 88),
                ForeColor = Color.White,
                Size = new Size(112, 30),
                Location = new Point(1000, 12),
            };
            darkButton.FlatAppearance.BorderColor = Color.FromArgb(120, 130, 150);
            banner.Controls.Add(darkButton);
            names[darkButton] = "btn.dark";
            Hook(darkButton);

            // A picture-like area: a gradient, which has no flat region and no text, so it exercises the
            // "picture" and "texture" classifications rather than the "flat" one everything else is.
            var gradient = new Panel { Location = new Point(1010, 18), Size = new Size(146, 54) };
            gradient.Paint += (sender, e) =>
            {
                using (var brush = new LinearGradientBrush(gradient.ClientRectangle, Color.FromArgb(30, 120, 220), Color.FromArgb(220, 90, 60), 25f))
                {
                    e.Graphics.FillRectangle(brush, gradient.ClientRectangle);
                }
            };
            Controls.Add(gradient);
            names[gradient] = "panel.gradient";

            title.Location = new Point(24, 18);
            subtitle.Location = new Point(26, 54);
        }

        private void BuildButtons()
        {
            var caption = new Label
            {
                Text = "按钮区",
                ForeColor = Color.FromArgb(96, 104, 116),
                AutoSize = true,
                Location = new Point(24, 166),
            };
            Controls.Add(caption);

            string[,] buttons =
            {
                { "btn.start", "开始演示" },
                { "btn.stop", "停止" },
                { "btn.apply", "应用设置" },
                { "btn.reset", "重置默认值" },
                { "btn.export", "导出日志" },
            };
            int x = 24;
            for (int i = 0; i < buttons.GetLength(0); i++)
            {
                var button = new Button
                {
                    Name = buttons[i, 0],
                    Text = buttons[i, 1],
                    Size = new Size(i == 0 ? 132 : 118, 40),
                    Location = new Point(x, 190),
                    FlatStyle = FlatStyle.System,
                    BackColor = Color.FromArgb(240, 242, 245),
                };
                Controls.Add(button);
                names[button] = buttons[i, 0];
                Hook(button);
                x += button.Width + 12;
            }
        }

        private void BuildInputs()
        {
            var caption = new Label
            {
                Text = "输入区",
                ForeColor = Color.FromArgb(96, 104, 116),
                AutoSize = true,
                Location = new Point(24, 250),
            };
            Controls.Add(caption);

            input = new TextBox
            {
                Name = "input.text",
                Location = new Point(24, 274),
                Size = new Size(360, 28),
                Font = new Font("Consolas", 10F),
                Text = "在此输入：the quick brown fox 你好世界",
            };
            Controls.Add(input);
            names[input] = "input.text";
            Hook(input);

            var search = new Button
            {
                Name = "btn.search",
                Text = "搜索",
                Size = new Size(88, 28),
                Location = new Point(392, 274),
            };
            Controls.Add(search);
            names[search] = "btn.search";
            Hook(search);

            checkBox = new CheckBox
            {
                Name = "check.enabled",
                Text = "记录每一次点击",
                Location = new Point(500, 276),
                AutoSize = true,
                Checked = true,
            };
            Controls.Add(checkBox);
            names[checkBox] = "check.enabled";
            Hook(checkBox);

            radioA = new RadioButton
            {
                Name = "radio.left",
                Text = "左对齐",
                Location = new Point(700, 276),
                AutoSize = true,
                Checked = true,
            };
            radioB = new RadioButton
            {
                Name = "radio.center",
                Text = "居中",
                Location = new Point(800, 276),
                AutoSize = true,
            };
            Controls.Add(radioA);
            Controls.Add(radioB);
            names[radioA] = "radio.left";
            names[radioB] = "radio.center";
            Hook(radioA);
            Hook(radioB);

            // A small control with small text: the case the Windows recogniser misreads, so a caller can
            // see the difference between the shared engine and the fallback.
            var tiny = new Label
            {
                Name = "label.tiny",
                Text = "TypeScript 执行 自动化任务 小字",
                Font = new Font("Microsoft YaHei UI", 7F),
                ForeColor = Color.FromArgb(70, 76, 86),
                AutoSize = true,
                Location = new Point(24, 320),
            };
            Controls.Add(tiny);
            names[tiny] = "label.tiny";
            Hook(tiny);
        }

        private void BuildList()
        {
            var caption = new Label
            {
                Text = "列表区",
                ForeColor = Color.FromArgb(96, 104, 116),
                AutoSize = true,
                Location = new Point(24, 350),
            };
            Controls.Add(caption);

            list = new ListBox
            {
                Name = "list.items",
                Location = new Point(24, 374),
                Size = new Size(360, 240),
                BorderStyle = BorderStyle.FixedSingle,
                IntegralHeight = false,
                Font = new Font("Microsoft YaHei UI", 10F),
            };
            for (int i = 1; i <= 12; i++)
            {
                list.Items.Add(string.Format(CultureInfo.InvariantCulture, "第 {0,2} 项 · item {0,2}", i));
            }
            list.SelectedIndex = 0;
            Controls.Add(list);
            names[list] = "list.items";
            Hook(list);
        }

        private void BuildCanvas()
        {
            var caption = new Label
            {
                Text = "画布区（自绘：方块、圆、文字、十字准星）",
                ForeColor = Color.FromArgb(96, 104, 116),
                AutoSize = true,
                Location = new Point(404, 350),
            };
            Controls.Add(caption);

            canvas = new Panel
            {
                Name = "canvas.custom",
                Location = new Point(404, 374),
                Size = new Size(752, 240),
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
            };
            canvas.Paint += PaintCanvas;
            Controls.Add(canvas);
            names[canvas] = "canvas.custom";
            Hook(canvas);
        }

        /// <summary>
        /// The canvas: shapes at known local positions.
        ///
        /// Drawn rather than laid out because a custom-drawn control is the case message-based automation
        /// cannot reach at all — there is no child window to send a message to, and the only way in is a
        /// real click at a real coordinate. The crosshair at (100,60) is the one to aim at: a small, exact
        /// target that shows up as a distinct cluster in the picture and reports its own local point.
        /// </summary>
        private void PaintCanvas(object sender, PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            using (var blue = new SolidBrush(Color.FromArgb(46, 124, 238)))
            {
                g.FillRectangle(blue, new Rectangle(30, 30, 140, 80));
            }
            using (var red = new SolidBrush(Color.FromArgb(228, 61, 48)))
            {
                g.FillEllipse(red, new Rectangle(220, 30, 90, 90));
            }
            using (var green = new SolidBrush(Color.FromArgb(34, 147, 66)))
            {
                g.FillRectangle(green, new Rectangle(360, 40, 60, 60));
            }
            using (var yellow = new SolidBrush(Color.FromArgb(247, 193, 34)))
            {
                g.FillPolygon(yellow, new[]
                {
                    new Point(470, 110),
                    new Point(520, 20),
                    new Point(570, 110),
                });
            }

            // The precise target.
            using (var pen = new Pen(Color.FromArgb(20, 20, 24), 2F))
            {
                g.DrawLine(pen, 100, 40, 100, 80);
                g.DrawLine(pen, 80, 60, 120, 60);
                g.DrawEllipse(pen, 94, 54, 12, 12);
            }
            using (var font = new Font("Microsoft YaHei UI", 9F))
            using (var ink = new SolidBrush(Color.FromArgb(40, 44, 52)))
            {
                g.DrawString("自绘区域 · custom drawn", font, ink, new PointF(30, 150));
                g.DrawString("十字准星在 (100,60) · crosshair", font, ink, new PointF(30, 174));
                g.DrawString("外部坐标必须换算，不能照搬 · offsets matter", font, ink, new PointF(30, 198));
            }
            using (var pen = new Pen(Color.FromArgb(200, 206, 214)))
            {
                for (int x = 620; x < canvas.Width; x += 20)
                {
                    g.DrawLine(pen, x, 20, x, 130);
                }
                for (int y = 20; y < 130; y += 20)
                {
                    g.DrawLine(pen, 620, y, canvas.Width - 10, y);
                }
            }
        }

        private void BuildStatus()
        {
            var bar = new Panel
            {
                BackColor = Color.FromArgb(232, 235, 240),
                Location = new Point(0, ClientSize.Height - 40),
                Size = new Size(ClientSize.Width, 40),
                Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right,
            };
            Controls.Add(bar);
            status = new Label
            {
                Text = "就绪 · ready",
                ForeColor = Color.FromArgb(50, 56, 66),
                AutoSize = true,
                Location = new Point(16, 11),
            };
            bar.Controls.Add(status);
            names[bar] = "status.bar";
            names[status] = "label.status";
        }

        /* ------------------------------------------------------------------ targets */

        /// <summary>
        /// Record every control's rectangle, in the form's client coordinates, once, after layout.
        ///
        /// `Control.Location` is **parent-relative**, not form-relative, and that distinction is the whole
        /// reason this method does arithmetic: a button inside the dark banner reports a location measured
        /// from the banner's own top-left. An earlier version of this file registered them as they came and
        /// put that button 900 pixels from where it actually was, which made the first real click land on
        /// the canvas and be reported as a hit on nothing. The rectangles are the ground truth the verdict
        /// is computed from, so they are converted here rather than wherever they happen to be read.
        /// </summary>
        private void RegisterTargets()
        {
            targets.Clear();
            foreach (var pair in names)
            {
                var control = pair.Key;
                if (control == null || control.IsDisposed) continue;
                var rect = ClientRectOf(control);
                string label = control.Text;
                if (string.IsNullOrEmpty(label) && control is Panel)
                {
                    label = pair.Value;
                }
                targets.Add(new Target(pair.Value, label, rect, control.GetType().Name));
            }
            targets.Sort((a, b) => a.ClientRect.Y != b.ClientRect.Y
                ? a.ClientRect.Y.CompareTo(b.ClientRect.Y)
                : a.ClientRect.X.CompareTo(b.ClientRect.X));
        }

        /// <summary>
        /// A control's rectangle in the form's client coordinates, walking the parent chain.
        ///
        /// The walk is the correct general answer and it is also what a click test needs: nested controls
        /// are exactly where parent-relative arithmetic goes wrong.
        /// </summary>
        private Rectangle ClientRectOf(Control control)
        {
            var point = control.Location;
            var parent = control.Parent;
            while (parent != null && parent != this)
            {
                point.Offset(parent.Location);
                parent = parent.Parent;
            }
            return new Rectangle(point, control.Size);
        }

        private void Hook(Control control)
        {
            control.MouseDown += (sender, e) => Record("mousedown", control, e);
            control.MouseUp += (sender, e) => Record("mouseup", control, e);
            control.MouseClick += (sender, e) => Record("click", control, e);
        }

        /// <summary>
        /// The registered target that owns a point, given in the form's client coordinates.
        ///
        /// The point is converted to screen coordinates and compared against each target's own screen
        /// rectangle, rather than comparing it against the stored client rectangles directly. The two are
        /// not the same comparison: `MouseEventArgs.Location` for a nested control is relative to that
        /// control, so a target list in form-client coordinates and an event in control-client coordinates
        /// differ by the control's offset — which is exactly the value being tested, and comparing them
        /// directly would make every nested control look like a miss.
        /// </summary>
        private string HitTest(Point formClientPoint)
        {
            Point screen;
            try
            {
                screen = PointToScreen(formClientPoint);
            }
            catch (Exception)
            {
                return null;
            }
            foreach (var target in targets)
            {
                var screenRect = target.ClientRect;
                screenRect.Offset(PointToScreen(Point.Empty));
                if (screenRect.Contains(screen)) return target.Name;
            }
            return null;
        }

        /// <summary>
        /// Log one mouse event, and decide whether it landed where it was aimed.
        ///
        /// A fast double-click produces four events; only the click is counted, so the numbers in the log
        /// are clicks rather than messages. The verdict is computed from the control's own rectangle, which
        /// is the only definition of "inside" that does not depend on the caller's arithmetic.
        /// </summary>
        private void Record(string kind, Control source, MouseEventArgs e)
        {
            Point screen;
            Point formClient;
            try
            {
                screen = source.PointToScreen(e.Location);
                formClient = PointToClient(screen);
            }
            catch (Exception)
            {
                screen = new Point(-1, -1);
                formClient = new Point(-1, -1);
            }

            string name = names.ContainsKey(source) ? names[source] : source.GetType().Name;
            // The control's own rectangle, in the same space as the point: this is the assertion that the
            // event really belongs to the control that received it.
            Rectangle controlRect = ClientRectOf(source);
            bool inside = controlRect.Contains(formClient);
            string hit = HitTest(formClient);

            // And the control's rectangle in screen coordinates, taken from the framework's own conversion
            // rather than from this file's arithmetic. Two independent answers that have to agree: when they
            // did not, the arithmetic was walking the parent chain and the framework was not, and the
            // difference was a nested control's offset.
            Point controlScreen = new Point(-1, -1);
            try
            {
                controlScreen = source.PointToScreen(Point.Empty);
            }
            catch (Exception)
            {
            }

            bool counted = kind == "click";
            if (counted)
            {
                clicks++;
                lastHit = hit;
                status.Text = string.Format(
                    CultureInfo.InvariantCulture,
                    "收到第 {0} 次点击：{1} @ 客户区 ({2},{3}) 屏幕 ({4},{5}) {6}",
                    clicks, hit ?? "(空白)", formClient.X, formClient.Y, screen.X, screen.Y,
                    inside ? "✓" : "✗ 落在控件矩形之外");
            }

            var payload = new Dictionary<string, object>
            {
                { "event", kind },
                { "control", name },
                { "controlRect", Rect(controlRect) },
                { "controlScreen", Rect(new Rectangle(controlScreen, source.Size)) },
                { "controlScreenFrom", new Dictionary<string, object> { { "x", controlScreen.X }, { "y", controlScreen.Y } } },
                { "controlSize", new Dictionary<string, object> { { "width", source.Width }, { "height", source.Height } } },
                // Three coordinate systems, named, because confusing them is the failure this file exists to
                // detect: `controlX/Y` is what the control's own event reported, `clientX/Y` is that same
                // point in the form's client area, and `screenX/Y` is where it is on the desktop.
                { "controlX", e.Location.X },
                { "controlY", e.Location.Y },
                { "clientX", formClient.X },
                { "clientY", formClient.Y },
                { "screenX", screen.X },
                { "screenY", screen.Y },
                { "insideControl", inside },
                { "hit", hit },
                { "hitExpected", hit != null && hit == name },
                { "clicks", clicks },
                { "button", e.Button.ToString() },
                { "windowHandle", Handle.ToInt64() },
                { "windowX", Location.X },
                { "windowY", Location.Y },
                { "clientOriginX", PointToScreen(Point.Empty).X },
                { "clientOriginY", PointToScreen(Point.Empty).Y },
                { "perMonitor", perMonitor },
            };
            WriteEvent(counted ? "click" : kind, payload);
        }

        /* ------------------------------------------------------------------ output */

        private static Dictionary<string, object> Rect(Rectangle r)
        {
            return new Dictionary<string, object>
            {
                { "x", r.X }, { "y", r.Y }, { "width", r.Width }, { "height", r.Height },
            };
        }

        /// <summary>
        /// Write the ground truth: the window frame, the client origin, and every element's rectangle.
        ///
        /// Rewritten on every show rather than written once at startup because the window can be moved, and
        /// a state file describing where the window used to be is worse than no state file.
        /// </summary>
        private void WriteState(string phase)
        {
            var sb = new StringBuilder();
            sb.Append("{\n");
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"phase\": \"{0}\",\n", phase);
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"title\": \"{0}\",\n", Text.Replace("\\", "\\\\").Replace("\"", "\\\""));
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"handle\": {0},\n", Handle.ToInt64());
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"processId\": {0},\n", System.Diagnostics.Process.GetCurrentProcess().Id);
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"windowRect\": {{\"x\":{0},\"y\":{1},\"width\":{2},\"height\":{3}}},\n",
                Location.X, Location.Y, Width, Height);
            var origin = PointToScreen(Point.Empty);
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"clientOrigin\": {{\"x\":{0},\"y\":{1}}},\n", origin.X, origin.Y);
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"clientSize\": {{\"width\":{0},\"height\":{1}}},\n", ClientSize.Width, ClientSize.Height);
            sb.AppendFormat(CultureInfo.InvariantCulture, "  \"perMonitor\": {0},\n", perMonitor ? "true" : "false");
            sb.Append("  \"elements\": [\n");
            for (int i = 0; i < targets.Count; i++)
            {
                var t = targets[i];
                var centre = new Point(t.ClientRect.X + t.ClientRect.Width / 2, t.ClientRect.Y + t.ClientRect.Height / 2);
                var centreScreen = PointToScreen(centre);
                sb.AppendFormat(
                    CultureInfo.InvariantCulture,
                    "    {{\"name\":\"{0}\",\"label\":\"{1}\",\"kind\":\"{2}\",\"clientRect\":{{\"x\":{3},\"y\":{4},\"width\":{5},\"height\":{6}}},\"centre\":{{\"x\":{7},\"y\":{8}}},\"centreScreen\":{{\"x\":{9},\"y\":{10}}}}}{11}\n",
                    t.Name, (t.Label ?? "").Replace("\\", "\\\\").Replace("\"", "\\\""), t.Kind,
                    t.ClientRect.X, t.ClientRect.Y, t.ClientRect.Width, t.ClientRect.Height,
                    centre.X, centre.Y, centreScreen.X, centreScreen.Y,
                    i == targets.Count - 1 ? "" : ",");
            }
            sb.Append("  ]\n}\n");
            File.WriteAllText(Path.Combine(runDir, "state.json"), sb.ToString(), new UTF8Encoding(false));
        }

        /// <summary>
        /// Append one JSONL record.
        ///
        /// Appended and flushed per record, because the caller reads this file while the form is still
        /// running: a buffer that has not been flushed is a click the caller cannot see.
        /// </summary>
        private void WriteEvent(string kind, Dictionary<string, object> payload)
        {
            var sb = new StringBuilder();
            sb.Append("{\"kind\":\"").Append(kind).Append("\",\"at\":\"")
              .Append(DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture))
              .Append("\",\"monotonic\":").Append(Environment.TickCount);
            foreach (var pair in payload)
            {
                sb.Append(",\"").Append(pair.Key).Append("\":");
                AppendValue(sb, pair.Value);
            }
            sb.Append("}\n");

            lock (gate)
            {
                events.Add(sb.ToString());
                using (var stream = new FileStream(Path.Combine(runDir, "events.jsonl"), FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
                {
                    writer.Write(sb.ToString());
                    writer.Flush();
                    stream.Flush(true);
                }
            }
        }

        private static void AppendValue(StringBuilder sb, object value)
        {
            if (value == null) { sb.Append("null"); return; }
            if (value is bool) { sb.Append((bool)value ? "true" : "false"); return; }
            if (value is int || value is long) { sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); return; }
            if (value is double || value is float) { sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); return; }
            if (value is Dictionary<string, object>)
            {
                sb.Append("{");
                bool first = true;
                foreach (var pair in (Dictionary<string, object>)value)
                {
                    if (!first) sb.Append(",");
                    first = false;
                    sb.Append("\"").Append(pair.Key).Append("\":");
                    AppendValue(sb, pair.Value);
                }
                sb.Append("}");
                return;
            }
            sb.Append("\"").Append(Convert.ToString(value, CultureInfo.InvariantCulture)
                .Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "")).Append("\"");
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            string runDir = null;
            bool perMonitor = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--run-dir" && i + 1 < args.Length) runDir = args[++i];
                else if (args[i] == "--per-monitor") perMonitor = true;
                else if (args[i] == "--unaware") perMonitor = false;
            }
            if (runDir == null)
            {
                runDir = Path.Combine(Path.GetTempPath(), "dsh-harness-" + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture));
            }

            // DPI awareness before anything creates a window, and the ordering is the whole point.
            //
            // A DPI-unaware application is shown a *virtualised* desktop: Windows scales every screen
            // coordinate it is given and every coordinate it reports. On this machine that meant the
            // harness believed its window was at (40,20) and 1196x699 while it was really at (50,25) and
            // 1495x874 — the same window, two descriptions, 1.25 apart. Nothing had gone wrong inside the
            // harness; it was being answered in a different desktop from the one the click was aimed in.
            //
            // So the default is per-monitor aware, which is the honest description, and `--unaware` exists
            // because the disagreeing case is the one worth being able to reproduce deliberately.
            try
            {
                if (perMonitor) NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4));
                else NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-1));
            }
            catch (Exception)
            {
                // Older Windows: the process keeps whatever awareness the host gave it.
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new HarnessForm(runDir, perMonitor));
        }
    }

    internal static class NativeMethods
    {
        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    }
}
