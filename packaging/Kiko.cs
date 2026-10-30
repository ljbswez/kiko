// Built with Windows' .NET Framework compiler; no .NET SDK/runtime download.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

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
    private string logFile;

    public KikoWindow() {
        Text = "Kiko"; ClientSize = new Size(490, 210);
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
            info.EnvironmentVariables["PYTHONNOUSERSITE"] = "1";
            child = new Process(); child.StartInfo = info;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) return;
                Log(e.Data);
                if (e.Data.StartsWith("KIKO_READY ")) Ui(delegate { status.Text = "Kiko 正在运行\n" + url + "\n首次使用可在页面中下载 Small 模型。"; open.Enabled = true; OpenBrowser(); });
                if (e.Data.StartsWith("KIKO_REUSED ")) Ui(delegate { OpenBrowser(); Close(); });
                if (e.Data.StartsWith("KIKO_ERROR ")) Ui(delegate { status.Text = e.Data.Substring(11); });
            };
            child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            child.EnableRaisingEvents = true;
            child.Exited += delegate { Ui(delegate { open.Enabled = false; if (status.Text.StartsWith("正在") || status.Text.StartsWith("Kiko 正在")) status.Text = "服务已退出，请查看日志。检查完整解压、端口占用和磁盘空间后重试。"; }); };
            child.Start();
            try { job.Add(child); } catch { try { child.Kill(); } catch {} throw; }
            child.BeginOutputReadLine(); child.BeginErrorReadLine();
        } catch (Exception e) { Log(e.ToString()); status.Text = "启动失败：" + e.Message; if (job != null) job.Dispose(); }
    }
    [STAThread] public static void Main() {
        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new KikoWindow());
    }
}
