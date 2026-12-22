using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Relay Workbench")]
[assembly: AssemblyProduct("Relay Workbench")]

internal static class Launcher
{
    private static readonly bool Beta = BuildInfo.ReleaseVersion.Contains("-beta.");
    internal static string AppTitle
    {
        get { return "Relay Workbench · " + (Beta ? "Beta 测试版 " : "个人版 ") + BuildInfo.ReleaseVersion; }
    }
    private static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static readonly string Self = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
    [STAThread]
    private static int Main(string[] args)
    {
        bool openWindow = Array.IndexOf(args, "--no-open") < 0;
        string appDirectory = Path.Combine(Local, Beta ? "RelayWorkbenchBeta" : "RelayWorkbench");
        try
        {
            string installed = Path.Combine(Local, "Programs", "RelayWorkbenchBeta", "RelayWorkbench.exe");
            bool install = Beta && (openWindow || Array.IndexOf(args, "--install") >= 0)
                && !String.Equals(installed, Self, StringComparison.OrdinalIgnoreCase)
                && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("WORKBENCH_DATA"))
                && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("WORKBENCH_PORT"));
            int port = WorkbenchPort();
            string url = "http://127.0.0.1:" + port;
            using (var startup = new Mutex(false, @"Local\RelayWorkbench." + port))
            {
                bool acquired;
                try { acquired = startup.WaitOne(TimeSpan.FromSeconds(60)); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new InvalidOperationException("等待工作台启动超时。");
                try
                {
                    if (install)
                    {
                        if (!InstallBeta(installed, appDirectory, port, url, openWindow)) return 0;
                    }
                    else EnsureServer(appDirectory, url, port, openWindow);
                }
                finally { startup.ReleaseMutex(); }
            }
            if (install)
            {
                using (var child = Process.Start(new ProcessStartInfo(installed, openWindow ? "" : "--no-open")
                    { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(installed) }))
                {
                    if (openWindow) return 0;
                    child.WaitForExit();
                    return child.ExitCode;
                }
            }
            if (openWindow) OpenDesktop(url, Unpack(appDirectory), appDirectory);
            return 0;
        }
        catch (Exception error)
        {
            string message = error.Message;
            string log = Path.Combine(appDirectory, "launcher-error.txt");
            try
            {
                Directory.CreateDirectory(appDirectory);
                File.WriteAllText(log, DateTimeOffset.Now.ToString("O") + Environment.NewLine + error);
                message += Environment.NewLine + Environment.NewLine + log;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            if (openWindow) MessageBox.Show(message, "Relay Workbench", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void OpenDesktop(string url, string runtime, string appDirectory)
    {
        AppDomain.CurrentDomain.AssemblyResolve += (sender, arguments) =>
        {
            string name = new AssemblyName(arguments.Name).Name;
            if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
            return Assembly.LoadFrom(Path.Combine(runtime, "desktop", name + ".dll"));
        };
        DesktopWindow.Open(url, runtime, appDirectory);
    }

    private static int WorkbenchPort()
    {
        string configured = Environment.GetEnvironmentVariable("WORKBENCH_PORT");
        if (String.IsNullOrEmpty(configured)) return Beta ? 18739 : 8739;
        int port;
        if (!Int32.TryParse(configured, NumberStyles.None, CultureInfo.InvariantCulture, out port)
            || port < 1 || port > 65535)
            throw new InvalidOperationException("WORKBENCH_PORT 必须是 1 到 65535 之间的端口号。");
        return port;
    }

    private static string Digest(string file)
    {
        using (var sha = SHA256.Create())
        using (var stream = File.OpenRead(file))
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    // The downloaded EXE is also the per-user installer. It never accepts a
    // destination, patch URL or executable supplied by a web request.
    private static bool InstallBeta(string installed, string appDirectory, int port, string url, bool interactive)
    {
        string folder = Path.GetDirectoryName(installed);
        string data = Path.Combine(appDirectory, "data");
        string hash = Digest(Self);
        bool exists = File.Exists(installed);
        bool same = exists && Digest(installed) == hash;
        if (!same && interactive && MessageBox.Show((exists ? "更新到 " : "安装 ") + "Relay Workbench " +
            BuildInfo.ReleaseVersion + "？\n程序位置：" + folder + "\n测试版数据单独保存在 " + data +
            "\n将创建开始菜单快捷方式。", "Relay Workbench Beta", MessageBoxButtons.OKCancel,
            MessageBoxIcon.Information) != DialogResult.OK) return false;
        string runtime = Unpack(appDirectory);
        Directory.CreateDirectory(folder);
        if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("安装目录不能是链接。");
        if (!same)
        {
            if (HasListener(port))
            {
                string identity = LocationHash(data);
                if (IsWorkbench(url, identity, interactive))
                    throw new IOException("检测到正在运行的相同版本，请先关闭测试版。");
                if (HasListener(port)) throw new IOException("请先关闭测试版窗口，等待任务结束后重试。");
            }
            if (exists)
            {
                var start = new ProcessStartInfo(Path.Combine(runtime, "node.exe"), "beta-install.mjs")
                {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
                    StandardOutputEncoding = Encoding.UTF8, WorkingDirectory = Path.Combine(runtime, "workbench")
                };
                start.EnvironmentVariables["RELAY_BETA_EXE"] = installed;
                start.EnvironmentVariables["RELAY_BETA_DATA"] = data;
                start.EnvironmentVariables["RELAY_BETA_ROOT"] = Path.Combine(appDirectory, "updates", LocationHash(installed));
                start.EnvironmentVariables["RELAY_BETA_PACKAGE"] = Self;
                start.EnvironmentVariables["RELAY_BETA_SHA"] = hash;
                start.EnvironmentVariables["RELAY_BETA_COMMIT"] = BuildInfo.SourceVersion;
                using (var helper = Process.Start(start))
                {
                    string result = helper.StandardOutput.ReadToEnd();
                    helper.WaitForExit();
                    if (helper.ExitCode != 0) throw new IOException("更新未完成。" + result);
                }
            }
            else
            {
                string stage = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".tmp");
                try
                {
                    File.Copy(Self, stage);
                    if (Digest(stage) != hash) throw new IOException("安装包复制校验失败。");
                    File.Move(stage, installed);
                }
                finally { if (File.Exists(stage)) File.Delete(stage); }
            }
        }
        string link = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Relay Workbench Beta.lnk");
        Directory.CreateDirectory(Path.GetDirectoryName(link));
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        dynamic shortcut = shell.CreateShortcut(link);
        if (File.Exists(link) && !String.Equals((string)shortcut.TargetPath, installed, StringComparison.OrdinalIgnoreCase))
            throw new IOException("已有同名快捷方式指向其他程序，已保留。请直接打开 " + installed);
        shortcut.TargetPath = installed;
        shortcut.Arguments = "";
        shortcut.WorkingDirectory = folder;
        shortcut.IconLocation = installed + ",0";
        shortcut.Save();
        return true;
    }

    private static string LocationHash(string path)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToUpperInvariant()))).Replace("-", "").ToLowerInvariant();
    }

    private static void EnsureServer(string appDirectory, string url, int port, bool interactive)
    {
        string exe = Self;
        string updates = Path.Combine(appDirectory, "updates", LocationHash(exe));
        string binding = Path.Combine(updates, "data-location.txt");
        string data = Environment.GetEnvironmentVariable("WORKBENCH_DATA");
        bool bind = String.IsNullOrEmpty(data);
        if (bind)
        {
            if (File.Exists(binding))
            {
                data = File.ReadAllText(binding);
                if (!Path.IsPathRooted(data) || !File.Exists(Path.Combine(data, "workbench.sqlite")))
                    throw new InvalidOperationException("找不到更新前的项目数据库，已停止启动。请检查 " + binding);
            }
            else
            {
                data = BuildInfo.ExistingDataDirectory;
                if (String.IsNullOrEmpty(data)) data = Path.Combine(appDirectory, "data");
                else if (!File.Exists(Path.Combine(data, "workbench.sqlite")))
                    throw new InvalidOperationException("找不到绑定的项目数据库。请检查 " + data);
            }
        }

        data = Path.GetFullPath(data);
        string identity;
        using (var sha = SHA256.Create())
            identity = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(data.TrimEnd('\\', '/').ToUpperInvariant()))).Replace("-", "").ToLowerInvariant();
        if (HasListener(port))
        {
            if (IsWorkbench(url, identity, interactive)) return;
            if (HasListener(port)) throw new InvalidOperationException("端口 " + port + " 已被占用，无法确认服务版本。请保存任务并关闭旧服务，或重启电脑后重新打开新版。");
        }
        string runtime = Unpack(appDirectory);
        var start = new ProcessStartInfo(Path.Combine(runtime, "node.exe"), "server.mjs")
        {
            WorkingDirectory = Path.Combine(runtime, "workbench"),
            UseShellExecute = false,
            CreateNoWindow = true
        };
        start.EnvironmentVariables["WORKBENCH_PORT"] = port.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["WORKBENCH_DATA"] = data;
        start.EnvironmentVariables["WORKBENCH_BUNDLE"] = BuildInfo.BundleHash;
        start.EnvironmentVariables["WORKBENCH_SOURCE"] = BuildInfo.SourceVersion;
        start.EnvironmentVariables["WORKBENCH_EXE"] = exe;
        start.EnvironmentVariables["WORKBENCH_RELEASE"] = BuildInfo.ReleaseVersion;
        start.EnvironmentVariables["WORKBENCH_UPDATE_ROOT"] = updates;
        start.EnvironmentVariables["WORKBENCH_BIND_DATA"] = bind ? "1" : "0";
        string tool = Path.Combine(updates, "tools", "ai-usagebar.exe");
        if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("WORKBENCH_USAGEBAR")) &&
            !File.Exists(Path.Combine(runtime, "tools", "ai-usagebar.exe")) && File.Exists(tool))
            start.EnvironmentVariables["WORKBENCH_USAGEBAR"] = tool;
        start.EnvironmentVariables["PATH"] += Path.PathSeparator + runtime;
        using (Process service = Process.Start(start))
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed < TimeSpan.FromSeconds(20))
            {
                if (IsWorkbench(url, identity, false)) return;
                if (service.HasExited)
                    throw new InvalidOperationException("工作台启动失败，退出码 " + service.ExitCode + "。数据目录：" + data);
                Thread.Sleep(150);
            }
        }
        throw new InvalidOperationException("等待工作台启动超时。");
    }

    private static bool HasListener(int port)
    {
        using (var client = new TcpClient())
        {
            try
            {
                client.Connect(IPAddress.Loopback, port);
                return true;
            }
            catch (SocketException error)
            {
                if (error.SocketErrorCode != SocketError.ConnectionRefused) throw;
                return false;
            }
        }
    }

    private static bool IsWorkbench(string url, string identity, bool interactive)
    {
        var request = (HttpWebRequest)WebRequest.Create(url + "/api/instance");
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = request.ReadWriteTimeout = 2000;
        string version;
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
            {
                version = response.Headers["X-Relay-Bundle"];
                if (String.IsNullOrEmpty(version)) return false;
                if (identity != response.Headers["X-Relay-Data"])
                    throw new InvalidOperationException("此端口的工作台使用另一个数据目录。已保留原服务，请核对数据目录和端口。");
                if (version == BuildInfo.BundleHash) return true;
                if (response.Headers["X-Relay-State"] != "idle")
                    throw new InvalidOperationException("旧版工作台有任务或窗口在使用。请等待任务完成，关闭所有旧窗口后再打开新版。");
            }
        }
        catch (WebException error)
        {
            if (error.Response != null) error.Response.Dispose();
            return false;
        }
        if (!interactive || MessageBox.Show("旧版服务已空闲。现在关闭旧服务并启动新版？项目数据将保留。", "升级 Relay Workbench",
            MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            throw new InvalidOperationException("旧版服务已保留。请双击新版工作台并确认升级。");
        var stop = (HttpWebRequest)WebRequest.Create(url + "/api/upgrade");
        stop.Proxy = null;
        stop.AllowAutoRedirect = false;
        stop.Timeout = 5000;
        stop.Method = "POST";
        stop.Headers["Origin"] = url;
        stop.Headers["X-Workbench"] = "1";
        var bytes = Encoding.UTF8.GetBytes("{\"bundle\":\"" + version + "\",\"identity\":\"" + identity + "\"}");
        stop.ContentLength = bytes.Length;
        using (var stream = stop.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
        using (var response = (HttpWebResponse)stop.GetResponse()) { }
        for (int i = 0; i < 40 && HasListener(request.RequestUri.Port); i++) Thread.Sleep(100);
        return false;
    }

    private static string Unpack(string appDirectory)
    {
        string versions = Path.Combine(appDirectory, "runtime");
        string runtime = Path.Combine(versions, BuildInfo.BundleHash);
        if (Directory.Exists(runtime)) return runtime;

        string staging = Path.Combine(versions, "extract-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        try
        {
            string root = Path.GetFullPath(staging) + Path.DirectorySeparatorChar;
            using (Stream bundle = Assembly.GetExecutingAssembly().GetManifestResourceStream("WorkbenchBundle"))
            {
                using (var sha = SHA256.Create())
                    if (BitConverter.ToString(sha.ComputeHash(bundle)).Replace("-", "").ToLowerInvariant() != BuildInfo.BundleHash)
                        throw new InvalidDataException("安装包已损坏，请重新下载。");
                bundle.Position = 0;
                using (var zip = new ZipArchive(bundle, ZipArchiveMode.Read))
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string file = Path.GetFullPath(Path.Combine(root, entry.FullName));
                    if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("安装包包含无效路径。");
                    if (entry.Name.Length == 0)
                    {
                        Directory.CreateDirectory(file);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    using (Stream input = entry.Open())
                    using (FileStream output = File.Create(file))
                        input.CopyTo(output);
                }
            }
            // Distinct test ports can start the same version concurrently.
            try { Directory.Move(staging, runtime); }
            catch (IOException) { if (!Directory.Exists(runtime)) throw; }
            return runtime;
        }
        finally
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
        }
    }
}
