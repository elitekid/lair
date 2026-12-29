// Step 0 of the Windows runner: can a process that is not in front bring a covered canvas window forward,
// drag in it with real input, and put the user's window and pointer back? Also what a covered window takes
// without coming forward (posted messages) and whether its picture can still be read.
// One executable, three roles: probe.exe (driver), probe.exe target <log>, probe.exe user <log>.
// Built inside the test VM with the C# 5 compiler of .NET Framework (see run-windows.ps1).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Probe {
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public MouseInput mi; }
  [StructLayout(LayoutKind.Sequential)] struct P { public int x, y; }
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr w);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr w, int cmd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, Input[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out P p);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr w, ref P p);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref P p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
  const uint MOVE = 1, LEFTDOWN = 2, LEFTUP = 4, VIRTUALDESK = 0x4000, ABSOLUTE = 0x8000;
  const uint WM_APP = 0x8000, WM_MOUSEMOVE = 0x200, WM_LBUTTONDOWN = 0x201, WM_LBUTTONUP = 0x202;

  static void Send(uint flags, int x, int y) {
    var i = new Input(); i.type = 0; i.mi.flags = flags;
    if ((flags & ABSOLUTE) != 0) {
      int left = GetSystemMetrics(76), top = GetSystemMetrics(77), w = GetSystemMetrics(78), h = GetSystemMetrics(79);
      i.mi.dx = (int)Math.Round((x - left) * 65535.0 / (w - 1)); i.mi.dy = (int)Math.Round((y - top) * 65535.0 / (h - 1));
    }
    SendInput(1, new[] { i }, Marshal.SizeOf(typeof(Input)));
  }
  static void Real(uint button, int x, int y) { Send(MOVE | ABSOLUTE | VIRTUALDESK | button, x, y); }

  // ---- the two windows -------------------------------------------------------------------------------------------
  class Logged : Form {
    readonly string log;
    public Logged(string path, string title) { log = path; Text = title; DoubleBuffered = true; StartPosition = FormStartPosition.Manual; }
    public void Note(string line) { using (var f = new FileStream(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)) { var b = Encoding.UTF8.GetBytes(line + "\n"); f.Write(b, 0, b.Length); } }
    // Moves count while the button is down as the messages say. (e.Button shows the physical button state, which a
    // posted message does not change; a program that asks for that state does not see a posted drag.)
    bool held;
    protected override void OnMouseDown(MouseEventArgs e) { held = true; Note("down " + e.X + " " + e.Y); Capture = true; }
    protected override void OnMouseMove(MouseEventArgs e) { if (held) Note("move " + e.X + " " + e.Y + ((e.Button & MouseButtons.Left) != 0 ? " state" : "")); }
    protected override void OnMouseUp(MouseEventArgs e) { held = false; Note("up " + e.X + " " + e.Y); }
  }
  class Target : Logged {
    public Target(string path) : base(path, "lair-probe-target") { Bounds = new Rectangle(120, 100, 640, 480); }
    protected override void OnPaint(PaintEventArgs e) { e.Graphics.Clear(Color.White); e.Graphics.FillRectangle(Brushes.Red, 20, 20, 120, 80); }
  }
  class UserApp : Logged {
    public UserApp(string path) : base(path, "lair-probe-user") { Bounds = Screen.PrimaryScreen.WorkingArea; }
    // "The user does something": this process receives the latest input and takes the front.
    protected override void WndProc(ref Message m) {
      if (m.Msg == (int)WM_APP + 1) {
        int x = (int)m.WParam, y = (int)m.LParam; SetForegroundWindow(Handle); Activate();
        Real(0, x, y); Send(LEFTDOWN, 0, 0); Send(LEFTUP, 0, 0); SetForegroundWindow(Handle); return;
      }
      base.WndProc(ref m);
    }
  }

  // ---- the driver ------------------------------------------------------------------------------------------------
  static bool Front(IntPtr w, int ms) { var t = Stopwatch.StartNew(); while (GetForegroundWindow() != w) { if (t.ElapsedMilliseconds > ms) return false; Thread.Sleep(5); } return true; }
  static bool Try(int method, IntPtr w) {
    uint pid; uint fore = GetWindowThreadProcessId(GetForegroundWindow(), out pid), me = GetCurrentThreadId(), owner = GetWindowThreadProcessId(w, out pid);
    if (method == 0) SetForegroundWindow(w);
    else if (method == 1) { AttachThreadInput(me, fore, true); AttachThreadInput(me, owner, true); BringWindowToTop(w); SetForegroundWindow(w); AttachThreadInput(me, owner, false); AttachThreadInput(me, fore, false); }
    else if (method == 2) { Send(MOVE, 0, 0); SetForegroundWindow(w); }
    else { ShowWindow(w, 6); ShowWindow(w, 9); SetForegroundWindow(w); }
    return Front(w, 150);
  }
  static List<string> Lines(string path) {
    var list = new List<string>(); if (!File.Exists(path)) return list;
    using (var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) using (var r = new StreamReader(f)) { string l; while ((l = r.ReadLine()) != null) list.Add(l); }
    return list;
  }
  // The events added after `from`: a down near a, at least `moves` moves, an up near b, in that order.
  static bool Dragged(string path, int from, P a, P b, int moves) {
    var t = Stopwatch.StartNew();
    while (t.ElapsedMilliseconds < 600) {
      var l = Lines(path); l.RemoveRange(0, Math.Min(from, l.Count));
      if (l.Count > 0 && l[l.Count - 1].StartsWith("up ")) {
        int downs = 0, ups = 0, seen = 0; foreach (var s in l) { if (s.StartsWith("down ")) downs++; else if (s.StartsWith("up ")) ups++; else seen++; }
        return downs == 1 && ups == 1 && seen >= moves && l[0].StartsWith("down ") && Near(l[0], a) && Near(l[l.Count - 1], b);
      }
      Thread.Sleep(10);
    }
    return false;
  }
  static bool Near(string line, P p) { var s = line.Split(' '); return Math.Abs(int.Parse(s[1]) - p.x) <= 2 && Math.Abs(int.Parse(s[2]) - p.y) <= 2; }

  static void Drive(string dir) {
    string targetLog = Path.Combine(dir, "target.log"), userLog = Path.Combine(dir, "user.log");
    File.Delete(targetLog); File.Delete(userLog);
    var self = Process.GetCurrentProcess().MainModule.FileName;
    var target = Process.Start(self, "target \"" + targetLog + "\"");
    var report = new StringBuilder();
    Process user = null;
    try {
      IntPtr tw = IntPtr.Zero; for (int i = 0; i < 100 && tw == IntPtr.Zero; i++) { Thread.Sleep(100); target.Refresh(); tw = target.MainWindowHandle; }
      user = Process.Start(self, "user \"" + userLog + "\"");
      IntPtr uw = IntPtr.Zero; for (int i = 0; i < 100 && uw == IntPtr.Zero; i++) { Thread.Sleep(100); user.Refresh(); uw = user.MainWindowHandle; }
      if (tw == IntPtr.Zero || uw == IntPtr.Zero) { File.WriteAllText(Path.Combine(dir, "result.json"), "{\"error\":\"no window\"}"); return; }
      Thread.Sleep(1500);
      var random = new Random(7);
      // The point of the user's own click must lie outside the target window: top left corner of the screen.
      Func<bool> userActs = () => { PostMessage(uw, WM_APP + 1, (IntPtr)(10 + random.Next(60)), (IntPtr)(10 + random.Next(60))); Thread.Sleep(120); return Front(uw, 1000); };

      var alone = new int[4]; var userFront = 0;
      for (int method = 0; method < 4; method++) for (int i = 0; i < 25; i++) {
        if (userActs()) userFront++;
        if (Try(method, tw)) alone[method]++;
        Send(MOVE, 0, 0); SetForegroundWindow(uw); Front(uw, 300);
      }

      int brought = 0, dragged = 0, restored = 0, pointer = 0, clean = 0, all = 0; var used = new int[4]; var times = new List<long>();
      for (int i = 0; i < 100; i++) {
        bool ready = userActs();
        var from = new P { x = 30 + random.Next(900), y = 600 + random.Next(100) }; SetCursorPos(from.x, from.y);
        int userLines = Lines(userLog).Count, targetLines = Lines(targetLog).Count;
        var clock = Stopwatch.StartNew();
        int got = -1; for (int m = 0; m < 4 && got < 0; m++) if (Try(m, tw)) got = m;
        bool a = ready && got >= 0, b = false;
        var p0 = new P { x = 40 + random.Next(200), y = 140 + random.Next(100) };
        var p1 = new P { x = 300 + random.Next(250), y = 260 + random.Next(150) };
        if (got >= 0) {
          used[got]++;
          var s0 = p0; var s1 = p1; ClientToScreen(tw, ref s0); ClientToScreen(tw, ref s1);
          Real(0, s0.x, s0.y); Thread.Sleep(8); Real(LEFTDOWN, s0.x, s0.y); Thread.Sleep(8);
          for (int k = 1; k <= 16; k++) { Real(0, s0.x + (s1.x - s0.x) * k / 16, s0.y + (s1.y - s0.y) * k / 16); Thread.Sleep(2); }
          Thread.Sleep(8); Real(LEFTUP, s1.x, s1.y);
          b = Dragged(targetLog, targetLines, p0, p1, 4);
        }
        SetForegroundWindow(uw); bool c = Front(uw, 500);
        SetCursorPos(from.x, from.y); Thread.Sleep(10); P now; GetCursorPos(out now); bool d = now.x == from.x && now.y == from.y;
        times.Add(clock.ElapsedMilliseconds);
        // Nothing of the drag may reach the user's window. Its own click of this round was logged before the count was taken.
        bool e = Lines(userLog).Count == userLines;
        if (a) brought++; if (b) dragged++; if (c) restored++; if (d) pointer++; if (e) clean++; if (a && b && c && d && e) all++;
      }

      // Without coming forward: posted messages into the covered canvas, and its picture while covered.
      int posted = 0, pictures = 0;
      for (int i = 0; i < 100; i++) {
        userActs();
        int n = Lines(targetLog).Count;
        var p0 = new P { x = 60 + i, y = 150 }; var p1 = new P { x = 400, y = 200 + i };
        Func<P, IntPtr> at = p => (IntPtr)((p.y << 16) | (p.x & 0xffff));
        PostMessage(tw, WM_LBUTTONDOWN, (IntPtr)1, at(p0));
        for (int k = 1; k <= 8; k++) PostMessage(tw, WM_MOUSEMOVE, (IntPtr)1, at(new P { x = p0.x + (p1.x - p0.x) * k / 8, y = p0.y + (p1.y - p0.y) * k / 8 }));
        PostMessage(tw, WM_LBUTTONUP, IntPtr.Zero, at(p1));
        if (Dragged(targetLog, n, p0, p1, 4) && GetForegroundWindow() == uw) posted++;
        using (var shot = new Bitmap(640, 480, PixelFormat.Format32bppArgb)) {
          using (var g = Graphics.FromImage(shot)) { var dc = g.GetHdc(); PrintWindow(tw, dc, 2); g.ReleaseHdc(dc); }
          var red = false; for (int y = 60; y < 140 && !red; y += 10) for (int x = 40; x < 140 && !red; x += 10) { var q = shot.GetPixel(x, y); red = q.R > 200 && q.G < 60 && q.B < 60; }
          if (red) pictures++;
        }
      }
      times.Sort();
      report.Append("{\"userWasFront\":" + userFront + ",\"aloneOf25\":{\"setForeground\":" + alone[0] + ",\"attachThreadInput\":" + alone[1] + ",\"injectThenSet\":" + alone[2] + ",\"minimizeRestore\":" + alone[3] + "}");
      report.Append(",\"of100\":{\"brought\":" + brought + ",\"dragged\":" + dragged + ",\"restored\":" + restored + ",\"pointer\":" + pointer + ",\"userUntouched\":" + clean + ",\"all\":" + all + "}");
      report.Append(",\"methodUsed\":[" + used[0] + "," + used[1] + "," + used[2] + "," + used[3] + "],\"msMedian\":" + times[50] + ",\"msMax\":" + times[99]);
      report.Append(",\"behindOf100\":{\"postedDrag\":" + posted + ",\"coveredPicture\":" + pictures + "}}");
      File.WriteAllText(Path.Combine(dir, "result.json"), report.ToString());
    } catch (Exception e) {
      File.WriteAllText(Path.Combine(dir, "result.json"), "{\"error\":\"" + e.ToString().Replace("\\", "\\\\").Replace("\"", "'").Replace("\r", " ").Replace("\n", " ") + "\"}");
    } finally {
      try { if (!target.HasExited) target.Kill(); } catch { }
      try { if (user != null && !user.HasExited) user.Kill(); } catch { }
    }
  }

  [STAThread] static void Main(string[] args) {
    SetProcessDPIAware();
    if (args.Length > 1 && args[0] == "target") Application.Run(new Target(args[1]));
    else if (args.Length > 1 && args[0] == "user") Application.Run(new UserApp(args[1]));
    else Drive(AppDomain.CurrentDomain.BaseDirectory);
  }
}
