using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;

namespace LecteurNatif;

/* Appli fermée, téléchargements pas finis : le moteur torrent (processus node à part, voir torrent-proc.js) continue seul.
   L'appli reste alors en icône près de l'horloge tant qu'il travaille : au survol, nombre de téléchargements et avancement ;
   menu « Ouvrir le Lecteur » et « Arrêter les téléchargements » (repris au prochain lancement). L'icône disparaît d'elle-même
   quand tout est fini, ou quand le Lecteur est rouvert (il reprend la main sur le moteur). */
sealed class Tray : ApplicationContext
{
    static readonly HttpClient http = new() { Timeout = TimeSpan.FromSeconds(4) };
    readonly NotifyIcon ni;
    readonly System.Windows.Forms.Timer tm;
    readonly int port;
    readonly ToolStripMenuItem head;
    int fails;
    bool busy;

    // même dossier temporaire que node (os.tmpdir() : TEMP d'abord)
    static string LockFile => Path.Combine(Environment.GetEnvironmentVariable("TEMP") is { Length: > 0 } t ? t : Path.GetTempPath(), "lecteur-iptv-torrents", ".proc.json");

    static int ReadPort()
    {
        try
        {
            var j = JsonNode.Parse(File.ReadAllText(LockFile));
            int pid = (int?)j?["pid"] ?? 0, p = (int?)j?["port"] ?? 0;
            using var pr = Process.GetProcessById(pid);   // processus disparu : exception
            return pr.HasExited ? 0 : p;
        }
        catch { return 0; }
    }
    static async Task<JsonNode?> Get(int port, string path)
    {
        try { return JsonNode.Parse(await http.GetStringAsync("http://127.0.0.1:" + port + path)); } catch { return null; }
    }

    // après la fermeture de la fenêtre : icône seulement si le moteur a encore des téléchargements à finir
    /* L'icône n'apparaît pas : la raison est notée dans tray.log (dossier des torrents), pour comprendre. Le moteur peut mettre
       quelques secondes à passer les films commencés en arrière-plan : vérifié toutes les 2 s pendant 20 s */
    public static void Log(string m) { try { var f = Path.Combine(Path.GetDirectoryName(LockFile)!, "tray.log"); if (File.Exists(f) && new FileInfo(f).Length > 100_000) File.Delete(f); File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + m + Environment.NewLine); } catch { } }
    public static void RunIfBusy()
    {
        try
        {
            string why = "";
            for (int i = 0; i < 10; i++)
            {
                Thread.Sleep(2000);
                int p = ReadPort(); if (p <= 0) { why = "moteur torrent arrêté"; continue; }
                var ping = Task.Run(() => Get(p, "/torrent/ping")).GetAwaiter().GetResult();
                if (ping == null) { why = "moteur torrent injoignable"; continue; }
                if (ping["busy"]?.GetValue<bool>() != true) { why = "rien à finir en arrière-plan"; continue; }
                Log("icône affichée"); Application.Run(new Tray(p)); return;
            }
            Log("icône pas affichée : " + why);
        }
        catch (Exception e) { Log("icône : erreur " + e.Message); }
    }

    Tray(int port)
    {
        this.port = port;
        // menu dans le style de l'appli : fond sombre, survol arrondi, coins arrondis (Windows 11), ligne d'état en tête
        var menu = new ContextMenuStrip { Renderer = new AppMenu(), ShowImageMargin = false, Font = new Font("Segoe UI", 10f), Padding = new Padding(4, 6, 4, 6) };
        head = new ToolStripMenuItem("Téléchargements en arrière-plan") { Enabled = false };
        menu.Items.Add(head);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Ouvrir le Lecteur", null, (s, e) => Open());
        menu.Items.Add("Arrêter les téléchargements", null, async (s, e) => { await Quit(); });
        foreach (ToolStripItem it in menu.Items) if (it is ToolStripMenuItem) it.Padding = new Padding(6, 7, 6, 7);
        menu.Opening += (s, e) => AppMenu.Round(menu.Handle);
        Icon ic; try { ic = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application; } catch { ic = SystemIcons.Application; }
        ni = new NotifyIcon { Icon = ic, Visible = true, Text = "Lecteur : téléchargements en arrière-plan", ContextMenuStrip = menu };
        ni.DoubleClick += (s, e) => Open();
        try { ni.ShowBalloonTip(8000, "Lecteur", "Les téléchargements continuent en arrière-plan. L'icône disparaîtra quand ils seront finis.", ToolTipIcon.None); } catch { }
        tm = new System.Windows.Forms.Timer { Interval = 5000 };
        tm.Tick += async (s, e) => await Tick();
        tm.Start();
        _ = Tick();
    }

    async Task Tick()
    {
        if (busy) return; busy = true;
        try
        {
            // Lecteur rouvert : il reprend le moteur (et a sa propre fenêtre Téléchargements)
            if (Process.GetProcessesByName("LecteurIPTV").Length > 1) { Done(); return; }
            var ping = await Get(port, "/torrent/ping");
            if (ping == null) { if (++fails >= 3) Done(); return; }
            fails = 0;
            if (ping["busy"]?.GetValue<bool>() != true) { Done(); return; }
            var l = await Get(port, "/torrent/list") as JsonArray;
            if (l == null) return;
            var act = l.Where(x => x?["st"]?.GetValue<string>() is "bg" or "held" or "vpn").ToList();
            if (act.Count == 0) return;
            double size = act.Sum(x => x?["size"]?.GetValue<double>() ?? 0), got = act.Sum(x => (x?["size"]?.GetValue<double>() ?? 0) * (x?["pct"]?.GetValue<double>() ?? 0));
            int pct = size > 0 ? (int)(got * 100 / size) : 0;
            bool vpn = act.Any(x => x?["st"]?.GetValue<string>() == "vpn");
            string txt = "Lecteur : " + act.Count + " téléchargement" + (act.Count > 1 ? "s" : "") + " (" + pct + " %)" + (vpn ? " · en pause, VPN coupé" : "");
            ni.Text = txt.Length > 127 ? txt[..127] : txt;
            head.Text = act.Count + " téléchargement" + (act.Count > 1 ? "s" : "") + " · " + pct + " %" + (vpn ? " · VPN coupé" : "");
        }
        catch { }
        finally { busy = false; }
    }

    void Open()
    {
        try { Process.Start(new ProcessStartInfo(Application.ExecutablePath) { UseShellExecute = true }); } catch { }
        Done();
    }
    async Task Quit()
    {
        try { using var r = await http.PostAsync("http://127.0.0.1:" + port + "/torrent/quit", new StringContent("")); } catch { }
        Done();
    }
    void Done()
    {
        try { tm.Stop(); } catch { }
        try { ni.Visible = false; ni.Dispose(); } catch { }
        ExitThread();
    }
}

/* Rendu du menu : couleurs de l'appli (fond #222221, survol #343331, texte #f3f2ef, ligne d'état grise) */
sealed class AppMenu : ToolStripProfessionalRenderer
{
    static readonly Color Bg = Color.FromArgb(0x22, 0x22, 0x21), Hover = Color.FromArgb(0x34, 0x33, 0x31), Txt = Color.FromArgb(0xf3, 0xf2, 0xef),
        Dim = Color.FromArgb(0xa9, 0xa7, 0xa1), Line = Color.FromArgb(0x3a, 0x39, 0x37);
    public AppMenu() : base(new Cols()) { RoundedEdges = false; }
    sealed class Cols : ProfessionalColorTable
    {
        public override Color ToolStripDropDownBackground => Bg;
        public override Color MenuBorder => Line;
        public override Color ImageMarginGradientBegin => Bg;
        public override Color ImageMarginGradientMiddle => Bg;
        public override Color ImageMarginGradientEnd => Bg;
    }
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
    // coins arrondis et bordure discrète (Windows 11 ; sans effet ailleurs)
    public static void Round(IntPtr h)
    {
        try { int round = 2, col = Line.R | (Line.G << 8) | (Line.B << 16); DwmSetWindowAttribute(h, 33, ref round, 4); DwmSetWindowAttribute(h, 34, ref col, 4); } catch { }
    }
    protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) => e.Graphics.Clear(Bg);
    protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
    {
        using var p = new Pen(Line); e.Graphics.DrawRectangle(p, 0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
    }
    protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
    {
        if (!e.Item.Selected || !e.Item.Enabled) return;
        var r = new Rectangle(2, 0, e.Item.Width - 4, e.Item.Height);
        using var path = new GraphicsPath(); int d = 12;
        path.AddArc(r.X, r.Y, d, d, 180, 90); path.AddArc(r.Right - d, r.Y, d, d, 270, 90); path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); path.AddArc(r.X, r.Bottom - d, d, d, 90, 90); path.CloseFigure();
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var b = new SolidBrush(Hover); e.Graphics.FillPath(b, path);
    }
    protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
    {
        // dessiné ici : le rendu de Windows impose son gris aux lignes désactivées (ligne d'état)
        TextRenderer.DrawText(e.Graphics, e.Text, e.TextFont, e.TextRectangle, e.Item.Enabled ? Txt : Dim, e.TextFormat);
    }
    protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
    {
        using var p = new Pen(Line); int y = e.Item.Height / 2; e.Graphics.DrawLine(p, 8, y, e.Item.Width - 8, y);
    }
}
