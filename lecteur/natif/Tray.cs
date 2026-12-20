using System.Diagnostics;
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
    public static void RunIfBusy()
    {
        try
        {
            Thread.Sleep(3000);                                   // le moteur note d'abord les films à finir (fermeture de l'appli)
            int p = ReadPort(); if (p <= 0) return;
            var ping = Task.Run(() => Get(p, "/torrent/ping")).GetAwaiter().GetResult();
            if (ping?["busy"]?.GetValue<bool>() != true) return;
            Application.Run(new Tray(p));
        }
        catch { }
    }

    Tray(int port)
    {
        this.port = port;
        var menu = new ContextMenuStrip();
        menu.Items.Add("Ouvrir le Lecteur", null, (s, e) => Open());
        menu.Items.Add("Arrêter les téléchargements (reprise au prochain lancement)", null, async (s, e) => { await Quit(); });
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
