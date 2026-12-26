using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Only geometry, project numbers and random pane IDs are persisted here.
// Each pane owns its own WebViews, navigation state and terminal.
internal sealed class DesktopLayout
{
    public sealed class Node
    {
        public string Key;
        public int Project;
        public Node First, Second;
        public bool Stacked;
        public double Ratio;
    }

    public sealed class Frame
    {
        public int X, Y, W, H;
        public bool Maximized;
        public Node Root;
    }

    private readonly string url, runtime, directory, file;
    private readonly Icon icon;
    private readonly List<Form> windows = new List<Form>();
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 40000, RecursionLimit = 12 };
    private readonly Timer timer = new Timer { Interval = 350 };
    private bool restoring = true, closing, exitRequested;
    private NotifyIcon tray;
    private const int Limit = 4;

    internal DesktopLayout(string url, string runtime, string directory, Icon icon)
    {
        this.url = url;
        this.runtime = runtime;
        this.directory = directory;
        this.icon = icon;
        file = Path.Combine(directory, "layout-" + new Uri(url).Port + ".json");
        timer.Tick += (s,e) => Save();
    }

    private bool Valid(Node node, HashSet<string> keys)
    {
        Guid id;
        if (node == null) return false;
        if (node.First != null && node.Second != null && node.Key == null)
            return node.Ratio > 0 && node.Ratio < 1 && Valid(node.First, keys) && Valid(node.Second, keys);
        return node.First == null && node.Second == null && (node.Key == "main" || Guid.TryParseExact(node.Key, "N", out id))
            && node.Project >= 0 && keys.Add(node.Key) && keys.Count <= Limit;
    }

    private Frame[] Load()
    {
        try
        {
            if (File.Exists(file) && new FileInfo(file).Length < 40000)
            {
                var frames = json.Deserialize<Frame[]>(File.ReadAllText(file));
                var keys = new HashSet<string>();
                if (frames != null && frames.Length > 0 && frames.Length <= Limit &&
                    frames.All(f => f != null && Valid(f.Root, keys)) && keys.Contains("main")) return frames;
            }
        }
        catch { }
        return new[] { new Frame { Root = new Node { Key = "main" } } };
    }

    internal void Run()
    {
        // Only one owner for a saved panel layout and its live terminal handles.
        // A second launch wakes that owner; no shell input crosses this signal.
        bool first;
        string name = @"Local\RelayWorkbench.Show." + new Uri(url).Port;
        using (var wake = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.AutoReset, name, out first))
        using (var poll = new Timer { Interval = 250 })
        using (var menu = new ContextMenuStrip())
        using (tray = new NotifyIcon { Icon = icon, Text = "Relay Workbench · 终端在后台运行", ContextMenuStrip = menu })
        {
            if (!first) { wake.Set(); return; }
            var frames = Load();
            var root = Open(frames[0]);
            root.Shown += (s,e) => {
                foreach (var frame in frames.Skip(1)) Open(frame).Show();
                restoring = false;
                poll.Start();
            };
            tray.DoubleClick += (s,e) => RestoreWindows();
            menu.Items.Add("打开工作台", null, (s,e) => RestoreWindows());
            menu.Items.Add("结束终端并关闭窗口", null, (s,e) => {
                if (HasTerminals() && MessageBox.Show("将结束所有分屏中的终端会话。Agent 任务仍由后台服务处理。",
                    Launcher.AppTitle,MessageBoxButtons.OKCancel,MessageBoxIcon.Warning) != DialogResult.OK) return;
                exitRequested = true;
                root.Close();
            });
            poll.Tick += (s,e) => {
                if (wake.WaitOne(0)) RestoreWindows();
                else if (tray.Visible && !HasTerminals()) root.Close();
            };
            Application.Run(root);
            poll.Stop();
            timer.Dispose();
            foreach (var window in windows.ToArray()) window.Dispose();
        }
    }

    private static bool ContainsTerminal(Control child)
    {
        var pane = child as DesktopWindow;
        if (pane != null) return pane.HasTerminal;
        return child.Controls.Cast<Control>().Any(ContainsTerminal);
    }

    private bool HasTerminals() { return windows.Any(w => !w.IsDisposed && ContainsTerminal(w)); }

    private void RestoreWindows()
    {
        if (closing || restoring) return;
        foreach (var host in windows)
        {
            host.Show();
            if (host.WindowState == FormWindowState.Minimized) host.WindowState = FormWindowState.Normal;
        }
        windows[0].Activate();
        tray.Visible = false;
    }

    private Form Open(Frame frame)
    {
        var host = new Form {
            Text = Launcher.AppTitle, Icon = icon, BackColor = Color.White, AutoScaleMode = AutoScaleMode.Dpi,
            AutoScaleDimensions = new SizeF(96,96), Size = new Size(1260,840),
            MinimumSize = new Size(650,460), StartPosition = FormStartPosition.CenterScreen
        };
        if (frame.W >= 650 && frame.H >= 460)
        {
            Rectangle rect = new Rectangle(frame.X,frame.Y,Math.Min(frame.W,16000),Math.Min(frame.H,9600));
            var area = Screen.FromRectangle(rect).WorkingArea;
            if (area.IntersectsWith(rect))
            {
                rect.Width = Math.Min(area.Width,rect.Width);
                rect.Height = Math.Min(area.Height,rect.Height);
                rect.X = Math.Max(area.Left,Math.Min(rect.X,area.Right-rect.Width));
                rect.Y = Math.Max(area.Top,Math.Min(rect.Y,area.Bottom-rect.Height));
                host.StartPosition = FormStartPosition.Manual;
                host.Bounds = rect;
            }
        }
        if (frame.Maximized) host.WindowState = FormWindowState.Maximized;
        windows.Add(host);
        host.Shown += (s,e) => Attach(host,frame.Root);
        host.Move += (s,e) => Schedule();
        host.ResizeEnd += (s,e) => Schedule();
        host.SizeChanged += (s,e) => Schedule();
        host.FormClosing += (s,e) => {
            if (host != windows[0]) return;
            Save();
            // The Agent server already runs separately. Only the PTY needs its
            // desktop owner. Do not intercept system shutdown or explicit exit.
            if (!exitRequested && e.CloseReason == CloseReason.UserClosing && HasTerminals())
            {
                e.Cancel = true;
                tray.Visible = true;
                foreach (var window in windows) window.Hide();
                tray.ShowBalloonTip(3000, "终端仍在运行", "双击托盘图标或重新打开工作台即可返回。", ToolTipIcon.Info);
                return;
            }
            closing = true;
        };
        host.FormClosed += (s,e) => {
            if (!closing) { windows.Remove(host); Schedule(); }
        };
        return host;
    }

    private SplitContainer Divide(Control parent, bool stacked, double ratio)
    {
        var split = new SplitContainer {
            Dock = DockStyle.Fill, Orientation = stacked ? Orientation.Horizontal : Orientation.Vertical,
            SplitterWidth = 5, BackColor = Color.FromArgb(225,225,225)
        };
        parent.Controls.Add(split);
        int extent = (stacked ? split.Height : split.Width) - split.SplitterWidth;
        int min = Math.Max(25,Math.Min(stacked ? 200 : 300,extent/3));
        if (extent > min*2)
        {
            split.SplitterDistance = Math.Min(extent-min,Math.Max(min,(int)Math.Round(ratio*extent)));
            split.Panel1MinSize = split.Panel2MinSize = min;
        }
        split.SplitterMoved += (s,e) => Schedule();
        return split;
    }

    private void Attach(Control parent, Node node)
    {
        if (node.First == null)
        {
            var pane = new DesktopWindow(url,runtime,directory,node.Key,node.Project);
            pane.Arrange = (action,project) => Arrange(pane,action,project);
            parent.Controls.Add(pane);
            pane.Show();
        }
        else
        {
            var split = Divide(parent,node.Stacked,node.Ratio);
            Attach(split.Panel1,node.First);
            Attach(split.Panel2,node.Second);
        }
    }

    private void Arrange(DesktopWindow pane, string action, int project)
    {
        if (closing || restoring || pane.IsDisposed) return;
        var parent = pane.Parent;
        if (action == "close")
        {
            if (pane.Key == "main") return;
            if (parent is Form) { ((Form)parent).Close(); return; }
            var split = (SplitContainer)parent.Parent;
            var remaining = (parent == split.Panel1 ? split.Panel2 : split.Panel1).Controls[0];
            split.Parent.Controls.Add(remaining);
            split.Dispose();
        }
        else
        {
            if (windows.Sum(w=>Count(w.Controls[0])) >= Limit) { pane.LayoutLimit(); return; }
            var fresh = new Node { Key = Guid.NewGuid().ToString("N"), Project = Math.Max(project,0) };
            if (action == "window") Open(new Frame { Root = fresh }).Show();
            else if (action == "right" || action == "below")
            {
                var split = Divide(parent,action=="below",0.5);
                split.Panel1.Controls.Add(pane);
                Attach(split.Panel2,fresh);
            }
        }
        Schedule();
    }

    private static int Count(Control child)
    {
        var split = child as SplitContainer;
        return split==null ? 1 : Count(split.Panel1.Controls[0])+Count(split.Panel2.Controls[0]);
    }

    private static Node Capture(Control view)
    {
        var pane = view as DesktopWindow;
        if (pane != null) return new Node { Key=pane.Key, Project=pane.Seed };
        var split = (SplitContainer)view;
        bool stacked = split.Orientation == Orientation.Horizontal;
        int extent = (stacked ? split.Height : split.Width) - split.SplitterWidth;
        double ratio = (double)split.SplitterDistance / Math.Max(1,extent);
        return new Node { Stacked=stacked, Ratio=Math.Max(0.05,Math.Min(0.95,ratio)),
            First=Capture(split.Panel1.Controls[0]),Second=Capture(split.Panel2.Controls[0]) };
    }

    private void Schedule()
    {
        if (!restoring && !closing) { timer.Stop(); timer.Start(); }
    }

    private void Save()
    {
        timer.Stop();
        if (closing || restoring) return;
        try
        {
            var frames = windows.Select(w => {
                var b = w.WindowState==FormWindowState.Normal ? w.Bounds : w.RestoreBounds;
                return new Frame { X=b.X,Y=b.Y,W=b.Width,H=b.Height,Maximized=w.WindowState==FormWindowState.Maximized,
                    Root=Capture(w.Controls[0]) };
            }).ToArray();
            string temp=file+"."+Guid.NewGuid().ToString("N")+".tmp";
            File.WriteAllText(temp,json.Serialize(frames));
            if (File.Exists(file)) File.Replace(temp,file,null); else File.Move(temp,file);
        }
        catch (Exception error) { TraceError(error); }
    }

    private void TraceError(Exception error)
    {
        System.Diagnostics.Trace.WriteLine("Layout save: "+error.Message);
        foreach(var win in windows)
            if(!win.IsDisposed) win.Text=Launcher.AppTitle+" · 布局保存失败";
    }
}
