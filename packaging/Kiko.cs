// Built with Windows' .NET Framework compiler; no .NET SDK/runtime download.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyProduct("Kiko")]

internal sealed class ProcessJob : IDisposable {
    private IntPtr handle;
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint length);
    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr value);
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr Minimum, Maximum;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong A, B, C, D, E, F; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    public ProcessJob() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Exception("Cannot create process job.");
        ExtendedLimits limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        int size = Marshal.SizeOf(limits);
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!SetInformationJobObject(handle, 9, buffer, (uint)size)) throw new Exception("Cannot configure process job.");
        } catch { Dispose(); throw; }
        finally { Marshal.FreeHGlobal(buffer); }
    }
    public void Add(Process process) {
        if (!AssignProcessToJobObject(handle, process.Handle)) throw new Exception("Cannot manage Kiko process tree.");
    }
    public void Dispose() { if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; } }
}

internal sealed class KikoWindow : Form {
    private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    private readonly string url = "http://127.0.0.1:18787";
    private readonly Label status = new Label();
    private readonly Button open = new Button();
    private Process child;
    private ProcessJob job;
    private bool closing;
    private string logFile, profile;
    private WebView2 editor;
    private bool ready, checkingClose, allowClose;
    private readonly bool smoke = Array.IndexOf(Environment.GetCommandLineArgs(), "--smoke") >= 0;

    private async void OpenEditor() {
        try {
            editor = new WebView2 { Dock = DockStyle.Fill };
            Controls.Add(editor);
            editor.BringToFront();
            FormBorderStyle = FormBorderStyle.Sizable;
            MaximizeBox = true;
            MinimumSize = new Size(780, 570);
            ClientSize = new Size(Math.Min(1440, Screen.PrimaryScreen.WorkingArea.Width - 60),
                                  Math.Min(940, Screen.PrimaryScreen.WorkingArea.Height - 100));
            CenterToScreen();
            var env = await CoreWebView2Environment.CreateAsync(null, profile);
            await editor.EnsureCoreWebView2Async(env);
            if (closing) return;
            var web = editor.CoreWebView2;
            web.Settings.AreHostObjectsAllowed = false;
            web.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs args) {
                if (!args.Uri.StartsWith(url + "/", StringComparison.Ordinal)) args.Cancel = true;
            };
            web.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs args) {
                args.Handled = true;
                Uri target;
                if (args.IsUserInitiated && Uri.TryCreate(args.Uri, UriKind.Absolute, out target) && target.Scheme == "https")
                    Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true });
            };
            web.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs args) {
                var deferral = args.GetDeferral();
                BeginInvoke(new Action(delegate {
                    try {
                        using (var dialog = new SaveFileDialog()) {
                            dialog.FileName = Path.GetFileName(args.ResultFilePath);
                            dialog.OverwritePrompt = true;
                            if (dialog.ShowDialog(this) == DialogResult.OK) args.ResultFilePath = dialog.FileName;
                            else args.Cancel = true;
                        }
                    } catch (Exception error) { args.Cancel = true; Log(error.ToString()); }
                    finally { deferral.Complete(); }
                }));
            };
            web.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs args) {
                if (!args.Source.StartsWith(url + "/", StringComparison.Ordinal)) return;
                string command = args.TryGetWebMessageAsString();
                if (command == "ready") {
                    ready = true;
                    Log("KIKO_DESKTOP_READY");
                    if (smoke) Ui(delegate { Close(); });
                } else if (checkingClose && (command == "saved" || command == "busy")) {
                    checkingClose = false;
                    if (smoke) {
                        if (command == "saved") { Log("KIKO_DESKTOP_SAVED"); Environment.ExitCode = 0; }
                        allowClose = true;
                        Ui(delegate { Close(); });
                        return;
                    }
                    Ui(delegate {
                        if (command == "saved" || MessageBox.Show(this, "仍有任务或未保存的修改。强制退出会失去这些进度，继续吗？", "Kiko",
                            MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes) {
                            allowClose = true;
                            Close();
                        }
                    });
                }
            };
            web.Navigate(url + "/");
        } catch (Exception e) {
            Log(e.ToString());
            if (smoke) { Close(); return; }
            if (editor != null) editor.Dispose();
            status.Text = "桌面窗口加载失败，请检查 Microsoft Edge WebView2 运行时。可用浏览器继续工作。";
        }
    }

    public KikoWindow() {
        Text = "Kiko 1.0.0";
        if (smoke) { ShowInTaskbar = false; Opacity = 0; Environment.ExitCode = 1; }
        FormClosing += delegate(object sender, FormClosingEventArgs args) {
            if (!ready || allowClose) return;
            if (checkingClose) {
                args.Cancel = MessageBox.Show(this, "仍在等待保存，强制退出？", "Kiko", MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes;
                return;
            }
            args.Cancel = true;
            checkingClose = true;
            editor.CoreWebView2.PostWebMessageAsString("closing");
        };
        ClientSize = new Size(490, 210);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false;
        Font = new Font("Microsoft YaHei UI", 10);
        status.SetBounds(22, 20, 445, 95); status.Text = "正在启动本机识别服务…";
        open.SetBounds(22, 122, 140, 36); open.Text = "打开工作台"; open.Enabled = false;
        Button logs = new Button(); logs.SetBounds(175, 122, 135, 36); logs.Text = "查看日志";
        Button stop = new Button(); stop.SetBounds(324, 122, 140, 36); stop.Text = "退出 Kiko";
        Label note = new Label(); note.SetBounds(22, 175, 445, 24); note.Text = "关闭此窗口会停止本次启动的服务。请先保存或备份项目。"; note.Font = new Font(Font.FontFamily, 8);
        Controls.AddRange(new Control[] { status, open, logs, stop, note });
        open.Click += delegate { OpenBrowser(); };
        logs.Click += delegate { try { Process.Start("explorer.exe", Path.GetDirectoryName(logFile)); } catch (Exception e) { MessageBox.Show(e.Message); } };
        stop.Click += delegate { Close(); };
        Shown += delegate { StartKiko(); };
        FormClosed += delegate { closing = true; if (job != null) job.Dispose(); if (child != null) child.Dispose(); };
    }
    private void Ui(Action action) { if (!closing && !IsDisposed) { try { BeginInvoke(action); } catch (InvalidOperationException) {} } }
    private void OpenBrowser() { try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception e) { status.Text = "请手动打开 " + url + "\n" + e.Message; } }
    private void Log(string line) { try { File.AppendAllText(logFile, DateTime.Now.ToString("s") + " " + line + Environment.NewLine, Encoding.UTF8); } catch {} }
    private void StartKiko() {
        try {
            string data = Environment.GetEnvironmentVariable("KIKO_DATA_DIR");
            if (String.IsNullOrEmpty(data)) data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Kiko");
            profile = Path.Combine(data, "WebView2");
            Directory.CreateDirectory(Path.Combine(data, "logs"));
            logFile = Path.Combine(data, "logs", "launcher.log");
            string python = Path.Combine(root, "runtime", "base", "python.exe");
            if (!File.Exists(python)) throw new Exception("程序文件不完整，请重新解压整个 ZIP，再运行 Kiko.exe。");
            job = new ProcessJob();
            ProcessStartInfo info = new ProcessStartInfo(python, "-u -m backend.portable");
            info.WorkingDirectory = root; info.UseShellExecute = false; info.CreateNoWindow = true;
            info.RedirectStandardOutput = true; info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8; info.StandardErrorEncoding = Encoding.UTF8;
            info.EnvironmentVariables.Remove("PYTHONHOME"); info.EnvironmentVariables.Remove("PYTHONPATH");
            info.EnvironmentVariables["PYTHONUTF8"] = "1";
            info.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"] = "1";
            info.EnvironmentVariables["PYTHONNOUSERSITE"] = "1";
            child = new Process(); child.StartInfo = info;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) return;
                Log(e.Data);
                if (e.Data.StartsWith("KIKO_READY ")) Ui(delegate { status.Text = "Kiko 正在运行\n" + url + "\n首次使用可在页面中下载 Small 模型。"; open.Enabled = true; OpenEditor(); });
                if (e.Data.StartsWith("KIKO_REUSED ")) Ui(delegate { if (smoke) Close(); else OpenEditor(); });
                if (e.Data.StartsWith("KIKO_ERROR ")) Ui(delegate { status.Text = e.Data.Substring(11); if (smoke) Close(); });
            };
            child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            child.EnableRaisingEvents = true;
            child.Exited += delegate { Ui(delegate { open.Enabled = false; if (status.Text.StartsWith("正在") || status.Text.StartsWith("Kiko 正在")) status.Text = "服务已退出，请查看日志。检查完整解压、端口占用和磁盘空间后重试。"; }); };
            child.Start();
            try { job.Add(child); } catch { try { child.Kill(); } catch {} throw; }
            child.BeginOutputReadLine(); child.BeginErrorReadLine();
        } catch (Exception e) { Log(e.ToString()); status.Text = "启动失败：" + e.Message; if (job != null) job.Dispose(); if (smoke) Close(); }
    }
    [STAThread] public static void Main() {
        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
        bool owner;
        using (var mutex = new System.Threading.Mutex(true, @"Local\KikoEditor-1.0.0", out owner)) {
            if (!owner) {
                if (Array.IndexOf(Environment.GetCommandLineArgs(), "--smoke") >= 0) { Environment.ExitCode = 2; return; }
                foreach (Process other in Process.GetProcessesByName("Kiko")) {
                    if (other.Id != Process.GetCurrentProcess().Id && other.MainWindowTitle == "Kiko 1.0.0") {
                        ShowWindow(other.MainWindowHandle, 9);
                        SetForegroundWindow(other.MainWindowHandle);
                        break;
                    }
                }
                return;
            }
            Application.Run(new KikoWindow());
        }
    }
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int state);
}
