using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Relay Workbench")]
[assembly: AssemblyProduct("Relay Workbench")]
[assembly: AssemblyVersion("1.1.0.0")]

internal static class Launcher
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool openWindow = Array.IndexOf(args, "--no-open") < 0;
        string appDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RelayWorkbench");
        try
        {
            int port = WorkbenchPort();
            string url = "http://127.0.0.1:" + port;
            using (var startup = new Mutex(false, @"Local\RelayWorkbench." + port))
            {
                bool acquired;
                try { acquired = startup.WaitOne(TimeSpan.FromSeconds(60)); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new InvalidOperationException("等待工作台启动超时。");
                try { EnsureServer(appDirectory, url, port); }
                finally { startup.ReleaseMutex(); }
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
        if (String.IsNullOrEmpty(configured)) return 8739;
        int port;
        if (!Int32.TryParse(configured, NumberStyles.None, CultureInfo.InvariantCulture, out port)
            || port < 1 || port > 65535)
            throw new InvalidOperationException("WORKBENCH_PORT 必须是 1 到 65535 之间的端口号。");
        return port;
    }

    private static void EnsureServer(string appDirectory, string url, int port)
    {
        if (HasListener(port))
        {
            if (IsWorkbench(url)) return;
            throw new InvalidOperationException("端口 " + port + " 已有服务，无法识别为当前版本的 Relay Workbench。");
        }

        string runtime = Unpack(appDirectory);
        string data = Environment.GetEnvironmentVariable("WORKBENCH_DATA");
        if (String.IsNullOrEmpty(data))
        {
            data = BuildInfo.ExistingDataDirectory;
            if (String.IsNullOrEmpty(data) || !File.Exists(Path.Combine(data, "workbench.sqlite")))
                data = Path.Combine(appDirectory, "data");
        }

        var start = new ProcessStartInfo(Path.Combine(runtime, "node.exe"), "server.mjs")
        {
            WorkingDirectory = Path.Combine(runtime, "workbench"),
            UseShellExecute = false,
            CreateNoWindow = true
        };
        start.EnvironmentVariables["WORKBENCH_PORT"] = port.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["WORKBENCH_DATA"] = Path.GetFullPath(data);
        start.EnvironmentVariables["PATH"] += Path.PathSeparator + runtime;
        using (Process service = Process.Start(start))
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed < TimeSpan.FromSeconds(20))
            {
                if (IsWorkbench(url)) return;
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

    private static bool IsWorkbench(string url)
    {
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 1500;
        request.ReadWriteTimeout = 1500;
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var prefix = new char[65536];
                var html = new string(prefix, 0, reader.ReadBlock(prefix, 0, prefix.Length));
                return response.StatusCode == HttpStatusCode.OK
                    && html.Contains("id=\"open-workflow-canvas\"") && html.Contains("id=\"projects\"");
            }
        }
        catch (WebException error)
        {
            if (error.Response != null) error.Response.Dispose();
            return false;
        }
        catch (IOException) { return false; }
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
            using (var zip = new ZipArchive(bundle, ZipArchiveMode.Read))
            {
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
