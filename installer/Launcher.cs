// Zephir.exe - Windows tray launcher for the Zephir server.
// Starts the bundled Node server hidden, opens the owner page, sits in the
// tray. Quitting asks the server to shred every message in RAM first.
// Built with the C# 5 compiler that ships with Windows (.NET Framework 4).

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Zephir")]
[assembly: System.Reflection.AssemblyProduct("Zephir")]
[assembly: System.Reflection.AssemblyVersion("0.1.0.0")]

namespace Zephir
{
    static class Job
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoType, IntPtr info, uint len);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [StructLayout(LayoutKind.Sequential)]
        struct BASIC { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
        [StructLayout(LayoutKind.Sequential)]
        struct IO { public ulong a, b, c, d, e, f; }
        [StructLayout(LayoutKind.Sequential)]
        struct EXT { public BASIC Basic; public IO Io; public UIntPtr p, q, r, s; }

        static IntPtr handle = IntPtr.Zero;

        // The node process dies with this launcher, even if the launcher crashes.
        public static void Attach(Process p)
        {
            try
            {
                if (handle == IntPtr.Zero)
                {
                    handle = CreateJobObject(IntPtr.Zero, null);
                    EXT info = new EXT();
                    info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                    int len = Marshal.SizeOf(typeof(EXT));
                    IntPtr ptr = Marshal.AllocHGlobal(len);
                    Marshal.StructureToPtr(info, ptr, false);
                    SetInformationJobObject(handle, 9, ptr, (uint)len);
                    Marshal.FreeHGlobal(ptr);
                }
                AssignProcessToJobObject(handle, p.Handle);
            }
            catch { }
        }
    }

    class App : ApplicationContext
    {
        const int OwnerPort = 18841;
        static readonly string Base = AppDomain.CurrentDomain.BaseDirectory;
        static readonly string OwnerUrl = "http://127.0.0.1:" + OwnerPort + "/";

        NotifyIcon tray;
        Process node;
        string token;
        bool quitting;
        readonly LinkedList<string> log = new LinkedList<string>(); // in memory only, never written to disk
        readonly object logLock = new object();
        SynchronizationContext ui;

        public App(bool background)
        {
            ui = new WindowsFormsSynchronizationContext();
            tray = new NotifyIcon();
            try { tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { tray.Icon = SystemIcons.Application; }
            tray.Text = "Zephir - starting";
            ContextMenu menu = new ContextMenu();
            menu.MenuItems.Add("Open Zephir", delegate { OpenBrowser(); });
            menu.MenuItems.Add("Copy public address", delegate { CopyPublicAddress(); });
            menu.MenuItems.Add("Show server log", delegate { ShowLog(); });
            MenuItem auto = new MenuItem("Start with Windows", delegate(object s, EventArgs e) { ToggleAutostart((MenuItem)s); });
            auto.Checked = IsAutostart();
            menu.MenuItems.Add(auto);
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Quit (wipes all messages)", delegate { Quit(); });
            tray.ContextMenu = menu;
            tray.DoubleClick += delegate { OpenBrowser(); };
            tray.Visible = true;
            StartServer(!background);
        }

        void AddLog(string line)
        {
            if (line == null) return;
            lock (logLock)
            {
                log.AddLast(DateTime.Now.ToString("HH:mm:ss") + "  " + line);
                while (log.Count > 300) log.RemoveFirst();
            }
        }

        void StartServer(bool openWhenReady)
        {
            string nodeExe = Path.Combine(Base, "node\\node.exe");
            string script = Path.Combine(Base, "app\\server\\index.js");
            if (!File.Exists(nodeExe) || !File.Exists(script))
            {
                MessageBox.Show("Zephir files are missing. Please run Zephir-Setup.exe again.", "Zephir", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitNow();
                return;
            }
            byte[] rnd = new byte[24];
            new System.Security.Cryptography.RNGCryptoServiceProvider().GetBytes(rnd);
            token = BitConverter.ToString(rnd).Replace("-", "");

            ProcessStartInfo psi = new ProcessStartInfo(nodeExe, "\"" + script + "\"");
            psi.WorkingDirectory = Path.Combine(Base, "app");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.EnvironmentVariables["ZEPHIR_CONTROL_TOKEN"] = token;
            psi.EnvironmentVariables["NODE_ENV"] = "production";
            node = new Process();
            node.StartInfo = psi;
            node.EnableRaisingEvents = true;
            node.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { AddLog(e.Data); };
            node.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { AddLog(e.Data); };
            node.Exited += delegate { ui.Post(delegate { OnServerExit(); }, null); };
            try
            {
                node.Start();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Could not start Zephir: " + ex.Message, "Zephir", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitNow();
                return;
            }
            Job.Attach(node);
            node.BeginOutputReadLine();
            node.BeginErrorReadLine();

            Thread t = new Thread(delegate()
            {
                bool up = false;
                for (int i = 0; i < 120 && !up && !quitting; i++)
                {
                    try { using (WebClient wc = new WebClient()) { wc.DownloadString(OwnerUrl + "api/info"); up = true; } }
                    catch { Thread.Sleep(500); }
                }
                ui.Post(delegate
                {
                    if (!up) { tray.Text = "Zephir - not responding"; return; }
                    tray.Text = "Zephir - running";
                    tray.ShowBalloonTip(4000, "Zephir is running", "Messages live in RAM only. Quitting wipes them all.", ToolTipIcon.Info);
                    if (openWhenReady) OpenBrowser();
                }, null);
            });
            t.IsBackground = true;
            t.Start();
        }

        void OnServerExit()
        {
            if (quitting) return;
            tray.Text = "Zephir - stopped";
            string tail = "";
            lock (logLock) { foreach (string l in log) tail = l; }
            DialogResult r = MessageBox.Show(
                "The Zephir server stopped. All messages in RAM are gone.\n\nLast log line:\n" + tail + "\n\nStart it again?",
                "Zephir", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (r == DialogResult.Yes) StartServer(false); else ExitNow();
        }

        static void OpenBrowser()
        {
            try { Process.Start(OwnerUrl); } catch { }
        }

        void CopyPublicAddress()
        {
            try
            {
                using (WebClient wc = new WebClient())
                {
                    string json = wc.DownloadString(OwnerUrl + "api/info");
                    int i = json.IndexOf("\"publicUrl\":\"");
                    if (i < 0) return;
                    i += 13;
                    string url = json.Substring(i, json.IndexOf('"', i) - i);
                    Clipboard.SetText(url);
                    tray.ShowBalloonTip(3000, "Copied", url, ToolTipIcon.Info);
                }
            }
            catch { tray.ShowBalloonTip(3000, "Zephir", "Server is not answering yet.", ToolTipIcon.Warning); }
        }

        void ShowLog()
        {
            StringBuilder sb = new StringBuilder();
            lock (logLock) { foreach (string l in log) sb.AppendLine(l); }
            Form f = new Form();
            f.Text = "Zephir - server log (kept in memory only)";
            f.Width = 760; f.Height = 420;
            f.BackColor = Color.Black;
            try { f.Icon = tray.Icon; } catch { }
            TextBox tb = new TextBox();
            tb.Multiline = true; tb.ReadOnly = true; tb.ScrollBars = ScrollBars.Vertical; tb.Dock = DockStyle.Fill;
            tb.BackColor = Color.Black; tb.ForeColor = Color.FromArgb(0, 255, 102);
            tb.Font = new Font("Consolas", 9.5f);
            tb.Text = sb.ToString();
            f.Controls.Add(tb);
            f.Show();
            tb.SelectionStart = tb.Text.Length; tb.ScrollToCaret();
        }

        const string RunKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

        static bool IsAutostart()
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey)) { return k != null && k.GetValue("Zephir") != null; }
        }

        static void ToggleAutostart(MenuItem item)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (item.Checked) k.DeleteValue("Zephir", false);
                else k.SetValue("Zephir", "\"" + Application.ExecutablePath + "\" --background");
            }
            item.Checked = !item.Checked;
        }

        public void Quit()
        {
            quitting = true;
            tray.Text = "Zephir - wiping RAM";
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(OwnerUrl + "api/owner/shutdown");
                req.Method = "POST";
                req.Headers.Add("X-Zephir-Control", token);
                req.ContentLength = 0;
                req.Timeout = 4000;
                using (req.GetResponse()) { }
            }
            catch { }
            try { if (node != null && !node.WaitForExit(6000)) node.Kill(); } catch { }
            ExitNow();
        }

        void ExitNow()
        {
            quitting = true;
            tray.Visible = false;
            tray.Dispose();
            ExitThread();
        }

        // ---- uninstall --------------------------------------------------------

        public static void Uninstall()
        {
            if (MessageBox.Show("Remove Zephir from this PC?", "Uninstall Zephir", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            StopOthers();
            string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Zephir");
            bool wipeData = Directory.Exists(data) && MessageBox.Show(
                "Also delete the server's account data (member names, groups, public keys)?\n\nChoose No to keep it so a reinstall keeps your members.",
                "Uninstall Zephir", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
            try { if (wipeData) Directory.Delete(data, true); } catch { }
            try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Zephir.lnk")); } catch { }
            try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Zephir.lnk")); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zephir", false); } catch { }
            try { using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey)) { k.DeleteValue("Zephir", false); } } catch { }
            string dir = Base.TrimEnd('\\');
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c ping 127.0.0.1 -n 3 > nul & rmdir /s /q \"" + dir + "\"");
            psi.CreateNoWindow = true; psi.UseShellExecute = false;
            Process.Start(psi);
            MessageBox.Show("Zephir was removed.", "Zephir", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        /// Stop other Zephir launchers and the node server that runs from this folder.
        public static void StopOthers()
        {
            int me = Process.GetCurrentProcess().Id;
            foreach (Process p in Process.GetProcessesByName("Zephir")) { try { if (p.Id != me) { p.Kill(); p.WaitForExit(3000); } } catch { } }
            foreach (Process p in Process.GetProcessesByName("node"))
            {
                try { if (p.MainModule.FileName.StartsWith(Base, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(3000); } } catch { }
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            if (args.Length > 0 && args[0] == "--uninstall") { Uninstall(); return; }
            bool fresh;
            using (Mutex m = new Mutex(true, "Local\\ZephirLauncher", out fresh))
            {
                if (!fresh)
                {
                    if (!(args.Length > 0 && args[0] == "--background")) OpenBrowser();
                    return;
                }
                App app = new App(args.Length > 0 && args[0] == "--background");
                Application.Run(app);
            }
        }
    }
}
