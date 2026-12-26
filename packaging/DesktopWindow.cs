using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class DesktopWindow : Form
{
    private readonly Uri endpoint;
    private readonly string runtime;
    private readonly string dataDirectory;
    private readonly WebView2 workbench = new WebView2 { Dock = DockStyle.Fill };
    private readonly WebView2 browser = new WebView2 { Dock = DockStyle.Fill };
    private readonly Panel browserPanel = new Panel { Dock = DockStyle.Fill, Visible = false };
    private readonly TextBox address = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(6, 8, 6, 6) };
    private readonly Label browserStatus = new Label { Dock = DockStyle.Bottom, Height = 26, Padding = new Padding(6, 4, 0, 0), Visible = false };
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private Task browserInitialization;
    private Process terminal;
    internal bool HasTerminal { get { return terminal != null; } }
    private StreamWriter terminalInput;
    private Button back;
    private Button forward;
    private Button pick;
    private string pickerKey;
    private string previewTicket;

    internal static void Open(string url, string runtime, string appDirectory)
    {
        CoreWebView2Environment.SetLoaderDllFolderPath(Path.Combine(runtime, "desktop"));
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
            new DesktopLayout(url, runtime, appDirectory, icon).Run();
    }

    internal readonly string Key;
    internal readonly int Seed;
    internal Action<string,int> Arrange;
    internal void LayoutLimit() { Send(new {kind="layout-limit"}); }

    internal DesktopWindow(string url, string runtime, string dataDirectory,string key,int project)
    {
        Key=key;
        Seed=project;
        endpoint = new Uri(url + (key=="main" ? "" : "/#pane="+key+"&project="+project));
        TopLevel = false;
        Dock=DockStyle.Fill;
        FormBorderStyle=FormBorderStyle.None;
        Disposed += (s,e) => StopTerminal(false);
        this.runtime = runtime;
        this.dataDirectory = dataDirectory;
        Text = Launcher.AppTitle;
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        Size = new Size(1260, 840);
        MinimumSize = Size.Empty;
        BackColor = Color.White;
        Controls.Add(workbench);
        Controls.Add(browserPanel);

        var toolbar = new TableLayoutPanel
        {
            Dock = DockStyle.Top, Height = 44, RowCount = 1, ColumnCount = 7,
            BackColor = Color.FromArgb(243, 243, 243)
        };
        foreach (int width in new[] { 88, 52, 52, 52 }) toolbar.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, width));
        toolbar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        toolbar.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 68));
        toolbar.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 96));
        toolbar.Controls.Add(BrowserButton("返回工作台", ShowWorkbench), 0, 0);
        back = BrowserButton("后退", () => browser.CoreWebView2.GoBack());
        forward = BrowserButton("前进", () => browser.CoreWebView2.GoForward());
        back.Enabled = forward.Enabled = false;
        toolbar.Controls.Add(back, 1, 0);
        toolbar.Controls.Add(forward, 2, 0);
        toolbar.Controls.Add(BrowserButton("刷新", () => { if (browser.CoreWebView2 != null) browser.Reload(); }), 3, 0);
        address.AccessibleName = "网页地址";
        toolbar.Controls.Add(address, 4, 0);
        toolbar.Controls.Add(BrowserButton("打开", () => NavigateBrowser(address.Text)), 5, 0);
        pick = BrowserButton("点选元素", PickElement);
        pick.Enabled = false;
        toolbar.Controls.Add(pick, 6, 0);
        address.KeyDown += (sender, args) =>
        {
            if (args.KeyCode != Keys.Enter) return;
            args.SuppressKeyPress = true;
            NavigateBrowser(address.Text);
        };
        browserPanel.Controls.Add(browser);
        browserPanel.Controls.Add(browserStatus);
        browserPanel.Controls.Add(toolbar);
    }

    private static Button BrowserButton(string title, Action action)
    {
        var button = new Button { Text = title, Dock = DockStyle.Fill, Margin = new Padding(3, 5, 3, 5), FlatStyle = FlatStyle.Flat, BackColor = Color.White };
        button.FlatAppearance.BorderColor = Color.FromArgb(224, 224, 224);
        button.Click += (sender, args) => action();
        return button;
    }

    protected override async void OnShown(EventArgs args)
    {
        base.OnShown(args);
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDirectory, "workbench-webview"));
            await workbench.EnsureCoreWebView2Async(environment);
            var view = workbench.CoreWebView2;
            view.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Light;
            view.Settings.AreHostObjectsAllowed = false;
            view.NavigationStarting += (sender, change) =>
            {
                if (IsWorkbenchPage(change.Uri)) return;
                change.Cancel = true;
                Uri target;
                if (TryBrowserUrl(change.Uri, out target)) OpenBrowser(target);
            };
            view.NewWindowRequested += (sender, request) =>
            {
                request.Handled = true;
                Uri target;
                if (TryBrowserUrl(request.Uri, out target)) OpenBrowser(target);
            };
            view.WebMessageReceived += ReceiveMessage;
            view.Navigate(endpoint.AbsoluteUri);
        }
        catch (Exception error)
        {
            if (!IsDisposed) MessageBox.Show(this, "无法打开桌面工作台。请安装或修复 Microsoft Edge WebView2 Runtime（Windows x64），然后重新打开工作台。\nhttps://developer.microsoft.com/microsoft-edge/webview2/" +
                Environment.NewLine + error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private bool IsWorkbenchPage(string value)
    {
        Uri uri;
        return Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme == endpoint.Scheme &&
            uri.Host == endpoint.Host && uri.Port == endpoint.Port && uri.AbsolutePath == "/";
    }

    private bool TryBrowserUrl(string value, out Uri uri)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || (uri.Scheme != "http" && uri.Scheme != "https")) return false;
        return !uri.IsLoopback || uri.Port != endpoint.Port;
    }

    private void CancelPicker()
    {
        string key = pickerKey;
        pickerKey = null;
        pick.Text = "点选元素";
        if (key != null && browser.CoreWebView2 != null)
            browser.CoreWebView2.ExecuteScriptAsync("window." + key + "?.abort();delete window." + key);
    }

    private bool IsPreview(string source)
    {
        Uri uri;
        return TryBrowserUrl(source, out uri) && uri.IsLoopback && String.IsNullOrEmpty(uri.UserInfo);
    }

    private async void PickElement()
    {
        if (pickerKey != null) { CancelPicker(); SetBrowserStatus(""); return; }
        var view = browser.CoreWebView2;
        if (view == null || !IsPreview(view.Source)) { SetBrowserStatus("请先打开本机项目的预览地址。"); return; }
        string key = "__relayInspect_" + Guid.NewGuid().ToString("N");
        string source = view.Source;
        pickerKey = key;
        pick.Text = "取消点选";
        SetBrowserStatus("点击页面中的元素，按 Esc 取消。只会查找当前项目中的候选源码。");
        try
        {
            string script = File.ReadAllText(Path.Combine(runtime, "workbench", "assets", "preview-picker.js"), Encoding.UTF8);
            if (await view.ExecuteScriptAsync(script.Replace("__relayInspect_OWNERSHIP__", key)) != "true")
                throw new InvalidOperationException();
            while (pickerKey == key && browserPanel.Visible && !IsDisposed)
            {
                await Task.Delay(160);
                if (IsDisposed || pickerKey != key || view.Source != source) break;
                string result = await view.ExecuteScriptAsync("window." + key + "?.result");
                if (pickerKey != key || view.Source != source) break;
                if (result == "null") continue;
                if (result.Length > 16000) throw new InvalidOperationException();
                var picked = json.Deserialize<Dictionary<string, object>>(result);
                if (picked == null || picked.ContainsKey("cancel")) break;
                previewTicket = Guid.NewGuid().ToString("N");
                ShowWorkbench();
                Send(new { kind = "browser-selection", picked, ticket = previewTicket });
                return;
            }
            if (pickerKey == key) { CancelPicker(); SetBrowserStatus(""); }
        }
        catch
        {
            if (!IsDisposed && pickerKey == key) { CancelPicker(); SetBrowserStatus("无法点选当前页面，请刷新后重试。"); }
        }
    }

    private void ShowWorkbench()
    {
        CancelPicker();
        SetBrowserStatus("");
        browserPanel.Visible = false;
        workbench.BringToFront();
        workbench.Focus();
        Send(new { kind = "browser-preview-return" });
    }

    private async Task InitializeBrowser()
    {
        var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDirectory, "browser-webview"));
        await browser.EnsureCoreWebView2Async(environment);
        var view = browser.CoreWebView2;
        view.Settings.AreHostObjectsAllowed = false;
        view.Settings.IsWebMessageEnabled = false;
        foreach (string host in new[] { "127.0.0.1", "localhost", "[::1]" })
        {
            view.AddWebResourceRequestedFilter("http://" + host + ":" + endpoint.Port + "/*",
                CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        }
        view.WebResourceRequested += (sender, request) =>
        {
            Uri uri;
            if (Uri.TryCreate(request.Request.Uri, UriKind.Absolute, out uri) && uri.IsLoopback && uri.Port == endpoint.Port)
                request.Response = environment.CreateWebResourceResponse(new MemoryStream(), 403, "Forbidden", "");
        };
        view.NavigationStarting += (sender, change) =>
        {
            Uri target;
            CancelPicker();
            previewTicket = null;
            pick.Enabled = false;
            if (change.Uri == "about:blank") return;
            if (!TryBrowserUrl(change.Uri, out target)) { change.Cancel = true; return; }
            address.Text = target.AbsoluteUri;
            address.SelectionStart = address.TextLength;
            SetBrowserStatus("");
        };
        view.NewWindowRequested += (sender, request) =>
        {
            request.Handled = true;
            Uri target;
            if (TryBrowserUrl(request.Uri, out target)) view.Navigate(target.AbsoluteUri);
        };
        view.NavigationCompleted += (sender, navigation) =>
        {
            pick.Enabled = navigation.IsSuccess && IsPreview(view.Source);
            if (!navigation.IsSuccess && navigation.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                SetBrowserStatus("页面加载失败 · " + navigation.WebErrorStatus);
        };
        view.HistoryChanged += (sender, args) =>
        {
            back.Enabled = view.CanGoBack;
            forward.Enabled = view.CanGoForward;
        };
        view.Navigate("about:blank");
    }

    private void SetBrowserStatus(string message)
    {
        browserStatus.Text = message;
        browserStatus.Visible = message.Length > 0;
    }

    private int previewZoom = 100;

    private async void OpenBrowser(Uri target)
    {
        // Cover the existing WebView without hiding or navigating it, so it keeps its layout and scroll state.
        if (!browserPanel.Visible) Send(new { kind = "browser-preview-open" });
        browserPanel.Visible = true;
        browserPanel.BringToFront();
        address.Focus();
        try
        {
            if (browserInitialization == null) browserInitialization = InitializeBrowser();
            await browserInitialization;
            browser.ZoomFactor = previewZoom / 100.0;
            if (target != null) browser.CoreWebView2.Navigate(target.AbsoluteUri);
        }
        catch (Exception error)
        {
            browserInitialization = null;
            SetBrowserStatus("浏览器启动失败 · " + error.Message);
        }
    }

    private void NavigateBrowser(string value)
    {
        value = value.Trim();
        if (value.Length == 0) return;
        if (!value.Contains("://"))
            value = (value.StartsWith("localhost", StringComparison.OrdinalIgnoreCase) || value.StartsWith("127.0.0.1")
                ? "http://" : "https://") + value;
        Uri target;
        if (!TryBrowserUrl(value, out target))
        {
            SetBrowserStatus("请输入可访问的 HTTP 或 HTTPS 地址。");
            return;
        }
        OpenBrowser(target);
    }

    private void ReceiveMessage(object sender, CoreWebView2WebMessageReceivedEventArgs message)
    {
        if (!IsWorkbenchPage(message.Source) || !IsWorkbenchPage(workbench.CoreWebView2.Source)) return;
        try
        {
            var packet = json.Deserialize<Dictionary<string, object>>(message.WebMessageAsJson);
            object kind;
            if (packet == null || !packet.TryGetValue("kind", out kind)) return;
            switch (kind as string)
            {
                case "desktop-hello": Send(new { kind = "desktop-ready", main = Key=="main" }); break;
                case "layout":
                    object action, project;
                    if (packet.TryGetValue("action",out action) && packet.TryGetValue("project",out project) &&
                        action is string && project is int) OnWindow(()=>Arrange((string)action,(int)project));
                    break;
                case "preview-zoom":
                    object percent;
                    if (packet.TryGetValue("percent", out percent) && percent is int && (int)percent >= 80 && (int)percent <= 150)
                    {
                        previewZoom = (int)percent;
                        if (browser.CoreWebView2 != null) browser.ZoomFactor = previewZoom / 100.0;
                    }
                    break;
                case "browser-open": OpenBrowser(null); break;
                case "browser-reload-picked":
                    object ticket;
                    if (previewTicket != null && packet.TryGetValue("ticket", out ticket) && (ticket as string) == previewTicket
                        && browser.CoreWebView2 != null && IsPreview(browser.CoreWebView2.Source))
                    {
                        OpenBrowser(null);
                        browser.Reload();
                    }
                    else Send(new { kind = "browser-selection-expired" });
                    break;
                case "terminal-open": StartTerminal(packet); break;
                case "terminal-input":
                case "terminal-size": WriteTerminal(packet); break;
                case "terminal-stop": StopTerminal(true); break;
            }
        }
        catch (Exception error) { Send(new { kind = "terminal-error", message = error.Message }); }
    }

    private void Send(object data)
    {
        if (workbench.CoreWebView2 != null && IsWorkbenchPage(workbench.CoreWebView2.Source))
            workbench.CoreWebView2.PostWebMessageAsJson(json.Serialize(data));
    }

    private void StartTerminal(Dictionary<string, object> packet)
    {
        if (terminal != null) { Send(new { kind = "terminal-ready" }); return; }
        object value;
        string folder = packet.TryGetValue("cwd", out value) ? value as string : null;
        if (folder == null || !Path.IsPathRooted(folder) || !Directory.Exists(folder)) throw new InvalidOperationException("找不到项目目录。");
        var start = new ProcessStartInfo(Path.Combine(runtime, "node.exe"), "desktop-pty.mjs")
        {
            UseShellExecute = false, CreateNoWindow = true,
            WorkingDirectory = Path.Combine(runtime, "workbench"),
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables["PATH"] += Path.PathSeparator + runtime;
        var service = Process.Start(start);
        terminal = service;
        terminalInput = new StreamWriter(service.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
        service.OutputDataReceived += (sender, args) =>
        {
            if (args.Data == null) return;
            OnWindow(() =>
            {
                if (terminal != service || !IsWorkbenchPage(workbench.CoreWebView2.Source)) return;
                workbench.CoreWebView2.PostWebMessageAsJson(args.Data);
            });
        };
        service.ErrorDataReceived += (sender, args) =>
        {
            if (!String.IsNullOrWhiteSpace(args.Data))
                OnWindow(() => { if (terminal == service) Send(new { kind = "terminal-error", message = args.Data }); });
        };
        service.Exited += (sender, args) =>
        {
            service.WaitForExit();
            OnWindow(() =>
            {
                if (terminal == service)
                {
                    StopTerminal(false);
                    Send(new { kind = "terminal-ended" });
                }
                service.Dispose();
            });
        };
        service.BeginOutputReadLine();
        service.BeginErrorReadLine();
        service.EnableRaisingEvents = true;
        WriteTerminal(packet);
    }

    private void OnWindow(Action callback)
    {
        if (!IsHandleCreated || IsDisposed || Disposing) return;
        try { BeginInvoke(callback); }
        catch (InvalidOperationException) { }
    }

    private void WriteTerminal(Dictionary<string, object> message)
    {
        if (terminalInput != null) terminalInput.WriteLine(json.Serialize(message));
    }

    private void StopTerminal(bool notify)
    {
        terminal = null;
        if (terminalInput != null)
        {
            try { terminalInput.Dispose(); }
            catch (IOException) { }
            terminalInput = null;
        }
        if (notify) Send(new { kind = "terminal-exit" });
    }

    protected override void OnFormClosed(FormClosedEventArgs args)
    {
        StopTerminal(false);
        base.OnFormClosed(args);
    }
}
