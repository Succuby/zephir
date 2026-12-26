// Zephir-Setup.exe - one-click installer. No admin rights needed.
// Unpacks the embedded payload (Node + Zephir + tray launcher) into
// %LOCALAPPDATA%\Programs\Zephir, adds shortcuts and an uninstall entry,
// then starts Zephir.

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Zephir Setup")]
[assembly: AssemblyProduct("Zephir")]
[assembly: AssemblyVersion("0.1.2.0")]

namespace ZephirSetup
{
    class SetupForm : Form
    {
        const string Version = "0.1.2";
        static readonly Color Green = Color.FromArgb(0, 255, 102);
        static readonly Color Dim = Color.FromArgb(136, 136, 136);
        static readonly string InstallDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs\\Zephir");

        Label status;
        ProgressBar bar;
        Button go;
        CheckBox desktop, launch;

        SetupForm()
        {
            Text = "Zephir Setup";
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(520, 330);
            BackColor = Color.Black;
            ForeColor = Green;
            Font = new Font("Consolas", 10f);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Label logo = new Label();
            logo.Text = "ZEPHIR://";
            logo.Font = new Font("Consolas", 20f, FontStyle.Bold);
            logo.AutoSize = true;
            logo.Location = new Point(24, 20);
            Controls.Add(logo);

            Label info = new Label();
            info.Text = "Private chat that runs on this PC.\n" +
                        "RAM-only messages - end-to-end encrypted - invite only.\n\n" +
                        "Installs to: " + InstallDir + "\n" +
                        "No admin rights needed. Nothing else on your PC changes.";
            info.ForeColor = Dim;
            info.Location = new Point(26, 66);
            info.Size = new Size(470, 100);
            Controls.Add(info);

            desktop = MakeCheck("Desktop shortcut", 172);
            launch = MakeCheck("Start Zephir when done", 198);

            bar = new ProgressBar();
            bar.Location = new Point(26, 236);
            bar.Size = new Size(468, 12);
            bar.Style = ProgressBarStyle.Continuous;
            Controls.Add(bar);

            status = new Label();
            status.ForeColor = Dim;
            status.Location = new Point(26, 254);
            status.Size = new Size(470, 22);
            Controls.Add(status);

            go = new Button();
            go.Text = "INSTALL";
            go.FlatStyle = FlatStyle.Flat;
            go.FlatAppearance.BorderColor = Green;
            go.ForeColor = Green;
            go.BackColor = Color.Black;
            go.Location = new Point(374, 282);
            go.Size = new Size(120, 34);
            go.Click += delegate { Install(); };
            Controls.Add(go);
            AcceptButton = go;

            if (!TailscaleInstalled())
            {
                LinkLabel ts = new LinkLabel();
                ts.Text = "Tailscale is not installed - it gives your server its public address. Get it (free)";
                ts.LinkColor = Color.FromArgb(255, 176, 0);
                ts.ForeColor = Color.FromArgb(255, 176, 0);
                ts.Location = new Point(26, 282);
                ts.Size = new Size(340, 40);
                ts.LinkArea = new LinkArea(ts.Text.Length - 10, 10);
                ts.LinkClicked += delegate { Process.Start("https://tailscale.com/download/windows"); };
                Controls.Add(ts);
            }
        }

        CheckBox MakeCheck(string text, int y)
        {
            CheckBox c = new CheckBox();
            c.Text = text;
            c.Checked = true;
            c.Location = new Point(26, y);
            c.AutoSize = true;
            c.ForeColor = Green;
            Controls.Add(c);
            return c;
        }

        static bool TailscaleInstalled()
        {
            return File.Exists("C:\\Program Files\\Tailscale\\tailscale.exe") ||
                   File.Exists("C:\\Program Files (x86)\\Tailscale\\tailscale.exe");
        }

        void Install()
        {
            go.Enabled = false;
            desktop.Enabled = launch.Enabled = false;
            bool wantDesktop = desktop.Checked, wantLaunch = launch.Checked;
            Thread t = new Thread(delegate()
            {
                try
                {
                    Work(wantDesktop);
                    Invoke((MethodInvoker)delegate
                    {
                        bar.Value = bar.Maximum;
                        status.Text = "Done.";
                        if (wantLaunch) Process.Start(Path.Combine(InstallDir, "Zephir.exe"));
                        else MessageBox.Show("Zephir is installed. Start it from the Start menu.", "Zephir");
                        Close();
                    });
                }
                catch (Exception ex)
                {
                    Invoke((MethodInvoker)delegate
                    {
                        status.Text = "Failed.";
                        MessageBox.Show("Install failed: " + ex.Message, "Zephir Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        go.Enabled = true;
                    });
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        void Say(string text, int value)
        {
            BeginInvoke((MethodInvoker)delegate
            {
                status.Text = text;
                if (value >= 0) bar.Value = Math.Min(bar.Maximum, value);
            });
        }

        void Work(bool wantDesktop)
        {
            Say("Stopping any running Zephir...", 0);
            StopRunning();

            // Replace program files only; account data lives in %APPDATA%\Zephir and is kept.
            if (Directory.Exists(InstallDir))
            {
                foreach (string sub in new string[] { "app", "node" })
                {
                    string p = Path.Combine(InstallDir, sub);
                    if (Directory.Exists(p)) Directory.Delete(p, true);
                }
            }
            Directory.CreateDirectory(InstallDir);

            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            using (ZipArchive zip = new ZipArchive(s, ZipArchiveMode.Read))
            {
                int total = zip.Entries.Count, done = 0;
                Invoke((MethodInvoker)delegate { bar.Maximum = total + 5; });
                string root = Path.GetFullPath(InstallDir) + "\\";
                foreach (ZipArchiveEntry e in zip.Entries)
                {
                    string rel = e.FullName.Replace('/', '\\');
                    string dest = Path.GetFullPath(Path.Combine(InstallDir, rel));
                    if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue; // zip-slip guard
                    if (rel.EndsWith("\\")) { Directory.CreateDirectory(dest); }
                    else
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(dest));
                        e.ExtractToFile(dest, true);
                    }
                    done++;
                    if (done % 25 == 0 || done == total) Say("Copying files " + done + " / " + total, done);
                }
            }

            Say("Adding shortcuts...", -1);
            string exe = Path.Combine(InstallDir, "Zephir.exe");
            MakeShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Zephir.lnk"), exe);
            if (wantDesktop)
                MakeShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Zephir.lnk"), exe);

            using (RegistryKey k = Registry.CurrentUser.CreateSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zephir"))
            {
                k.SetValue("DisplayName", "Zephir");
                k.SetValue("DisplayVersion", Version);
                k.SetValue("Publisher", "Zephir (fork of Haven)");
                k.SetValue("DisplayIcon", exe);
                k.SetValue("InstallLocation", InstallDir);
                k.SetValue("UninstallString", "\"" + exe + "\" --uninstall");
                k.SetValue("URLInfoAbout", "https://github.com/Succuby/zephir");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                k.SetValue("EstimatedSize", (int)(DirSize(new DirectoryInfo(InstallDir)) / 1024), RegistryValueKind.DWord);
            }
        }

        static long DirSize(DirectoryInfo d)
        {
            long n = 0;
            foreach (FileInfo f in d.GetFiles("*", SearchOption.AllDirectories)) n += f.Length;
            return n;
        }

        static void StopRunning()
        {
            foreach (Process p in Process.GetProcessesByName("Zephir")) { try { p.Kill(); p.WaitForExit(3000); } catch { } }
            foreach (Process p in Process.GetProcessesByName("node"))
            {
                try
                {
                    if (p.MainModule.FileName.StartsWith(InstallDir, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(3000); }
                }
                catch { }
            }
        }

        static void MakeShortcut(string lnkPath, string target)
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            object lnk = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type lt = lnk.GetType();
            lt.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { target });
            lt.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk, new object[] { Path.GetDirectoryName(target) });
            lt.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { target + ",0" });
            lt.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { "Zephir - private RAM-only chat" });
            lt.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
        }

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.Run(new SetupForm());
        }
    }
}
