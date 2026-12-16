using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Windows.Forms;
using System.Threading.Tasks;
[assembly: System.Reflection.AssemblyVersion("@VERSION@.0")]
[assembly: System.Reflection.AssemblyProduct("Kiko Setup")]

internal sealed class Setup : Form {
    private const string VersionName = "@VERSION@";
    private const string Digest = "@SHA256@";
    private const long Bytes = @SIZE@L;
    private readonly string target = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                                  "Programs", "Kiko", VersionName);
    private readonly Button install = new Button();
    private readonly Label note = new Label();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly CheckBox shortcut = new CheckBox();

    private static void Extract(string folder, Action<int> report) {
        folder = Path.GetFullPath(folder);
        if (Directory.Exists(folder) || File.Exists(folder))
            throw new IOException("目标已存在，请先检查原有版本。安装程序不会覆盖已有文件。\n" + folder);
        string parent = Path.GetDirectoryName(folder);
        Directory.CreateDirectory(parent);
        string stage = Path.Combine(parent, ".k" + Guid.NewGuid().ToString("N").Substring(0, 10));
        string root = stage + Path.DirectorySeparatorChar;
        string zip = Path.Combine(stage, "payload.zip");
        Directory.CreateDirectory(stage);
        try {
            using (var source = File.OpenRead(Application.ExecutablePath))
            using (var archive = new FileStream(zip, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            using (var hash = SHA256.Create()) {
                source.Seek(-Bytes, SeekOrigin.End);
                source.CopyTo(archive, 1048576);
                archive.Position = 0;
                string actual = BitConverter.ToString(hash.ComputeHash(archive)).Replace("-", "").ToLowerInvariant();
                if (actual != Digest) throw new InvalidDataException("安装包校验失败，请重新获取完整安装包。");
                archive.Position = 0;
                report(10);
                using (var package = new ZipArchive(archive, ZipArchiveMode.Read)) {
                    int count = 0;
                    foreach (var entry in package.Entries) {
                        if (!entry.FullName.StartsWith("Kiko/", StringComparison.Ordinal) || entry.FullName.Contains(":"))
                            throw new InvalidDataException("安装文件名无效。");
                        string path = Path.GetFullPath(Path.Combine(root, entry.FullName.Substring(5)));
                        if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                            throw new InvalidDataException("安装路径无效。");
                        Directory.CreateDirectory(Path.GetDirectoryName(path));
                        using (var stream = entry.Open())
                        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write)) {
                            stream.CopyTo(output);
                            if (output.Length != entry.Length) throw new InvalidDataException("文件解压失败。");
                        }
                        if (++count % 200 == 0) report(10 + count * 89 / package.Entries.Count);
                    }
                }
            }
            File.Delete(zip);
            if (!File.Exists(Path.Combine(stage, "Kiko.exe"))) throw new InvalidDataException("缺少 Kiko.exe。");
            Directory.Move(stage, folder);
            report(100);
        } finally {
            if (Directory.Exists(stage)) Directory.Delete(stage, true);
        }
    }

    private void Link() {
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link = shell.CreateShortcut(Path.Combine(programs, "Kiko " + VersionName + ".lnk"));
        link.TargetPath = Path.Combine(target, "Kiko.exe");
        link.WorkingDirectory = target;
        link.Save();
    }

    private async void Start(object sender, EventArgs args) {
        install.Enabled = shortcut.Enabled = false;
        ControlBox = false;
        note.Text = "正在校验和解压本地识别引擎，请稍候…";
        try {
            await Task.Run(() => Extract(target, value => BeginInvoke(new Action(() => progress.Value = value))));
            note.Text = "安装完成。首次识别请在模型中心下载权重。\n" + target;
            if (shortcut.Checked) {
                try { Link(); } catch (Exception error) { MessageBox.Show("程序已安装，创建快捷方式失败。\n" + error.Message); }
            }
            install.Text = "启动 Kiko";
            install.Click -= Start;
            install.Click += delegate { Process.Start(Path.Combine(target, "Kiko.exe")); Close(); };
        } catch (Exception error) {
            note.Text = "安装未完成。请检查可用空间和文件权限。\n" + target;
            MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            shortcut.Enabled = true;
        } finally { ControlBox = true; install.Enabled = true; }
    }

    private Setup() {
        Text = "安装 Kiko " + VersionName;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 10);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        ClientSize = new Size(560, 228);
        note.SetBounds(22, 22, 515, 85);
        note.Text = "为当前用户安装 Kiko 和 CPU 识别引擎。模型权重按需下载。\n请预留至少 5 GB 空间，并安装 Edge WebView2 运行时。\n" + target;
        progress.SetBounds(22, 114, 514, 16);
        shortcut.SetBounds(22, 154, 310, 36);
        shortcut.Text = "在开始菜单创建快捷方式";
        shortcut.Checked = true;
        install.SetBounds(414, 154, 122, 40);
        install.Text = "开始安装";
        install.Click += Start;
        Controls.AddRange(new Control[] { note, progress, shortcut, install });
    }

    [STAThread] public static int Main(string[] args) {
        if (args.Length == 2 && args[0] == "--extract-test") {
            try { Extract(args[1], value => {}); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e); return 1; }
        }
        Application.EnableVisualStyles();
        Application.Run(new Setup());
        return 0;
    }
}
