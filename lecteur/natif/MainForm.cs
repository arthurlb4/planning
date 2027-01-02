using System.Diagnostics;
using System.Drawing;
using System.Net.NetworkInformation;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using static LecteurNatif.Natif;

namespace LecteurNatif;

/* Fenêtre unique de l'appli :
   - en bas, un cadre (Video) où mpv dessine la vidéo ;
   - au-dessus, la page (WebView2, moteur d'Edge) dans une couche DirectComposition de la même fenêtre, fond transparent :
     là où la page est transparente (zone du lecteur), on voit la vidéo ; ses commandes et menus passent par-dessus.
   Windows assemble les deux couches : déplacement, redimensionnement, plein écran restent toujours calés.
   La souris est transmise à la page par la fenêtre (le cadre vidéo, désactivé, ne la prend jamais). */
/* Cadre de la vidéo : « transparent » pour la souris (elle passe à la fenêtre, donc à la page posée au-dessus) */
public class VideoPanel : Panel
{
    /* cadre intérieur, toujours aux proportions exactes de la vidéo et centré (noir autour) : mpv y est attaché (--wid) et se
       met lui-même à la taille de ce cadre. Avant, mpv suivait le grand cadre pendant que l'appli le remettait au format de la
       vidéo : les deux se battaient pendant qu'on tire un bord (image étirée puis écrasée) */
    public readonly InnerPanel Inner = new() { BackColor = Color.Black };
    public VideoPanel() { Controls.Add(Inner); }
    public class InnerPanel : Panel
    {
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_NCHITTEST) { m.Result = (IntPtr)(-1); return; }
            base.WndProc(ref m);
        }
    }
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCHITTEST) { m.Result = (IntPtr)(-1); return; }   // HTTRANSPARENT
        base.WndProc(ref m);
    }
}

public class MainForm : Form
{
    const string PAGE = "https://franceinfoplanning.com/iptv/";
    static readonly Regex OWN = new(@"^https?://(www\.)?franceinfoplanning\.com/|^https://cdn\.jsdelivr\.net/|^https://planning-gcal\.|^https://([a-z0-9-]+\.)*(youtube(-nocookie)?\.com|ytimg\.com|googlevideo\.com|google\.com|gstatic\.com)/", RegexOptions.IgnoreCase);
    static readonly Regex IPTV = new(@"/(get|player_api|xmltv|panel_api)\.php|/(live|movie|series|timeshift)/|\.m3u8?(\?|$)|\.ts(\?|$)", RegexOptions.IgnoreCase);
    static readonly string UA = "LecteurIPTV/" + Application.ProductVersion.Split('+')[0] + " (Windows)";
    static readonly string DataDir = Program.Portable ? Path.Combine(AppContext.BaseDirectory, "donnees") : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LecteurIPTVNatif");

    IDCompositionDevice dcomp; IDCompositionTarget target; IDCompositionVisual root;
    CoreWebView2CompositionController comp; CoreWebView2 web;
    public readonly VideoPanel Video = new() { BackColor = Color.Black, Visible = false };
    Mpv mpv; Backend backend; CoreWebView2Environment webEnv; Form ytWin;
    bool tracking; IntPtr cursor = IntPtr.Zero; int sysCur; bool pageHide; bool wasMax;
    /* curseur : caché seulement quand la page le dit (message cur0, souris immobile sur la vidéo) ; sinon celui de la page
       (curseur de Windows par son numéro, curseur propre copié), et la flèche quand WebView2 n'en donne aucun (avant :
       « aucun » lu comme caché, le curseur ne revenait qu'en sortant du lecteur) */
    IntPtr CurNow() => pageHide ? IntPtr.Zero : sysCur != 0 ? LoadCursor(IntPtr.Zero, sysCur) : cursor != IntPtr.Zero ? cursor : LoadCursor(IntPtr.Zero, 32512);
    FormWindowState lastState = FormWindowState.Normal;

    public MainForm()
    {
        Text = "Lecteur";
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        BackColor = Color.FromArgb(0x16, 0x16, 0x15);
        StartPosition = FormStartPosition.Manual;
        FormBorderStyle = FormBorderStyle.Sizable;
        MinimumSize = new Size(480, 520);
        Directory.CreateDirectory(DataDir);
        LoadBounds();
        Controls.Add(Video);
        mpv = new Mpv(this);
    }

    // ---------- fenêtre sans bord (les boutons sont ceux de la page) mais redimensionnable, agrandissable, ancrable
    protected override void WndProc(ref Message m)
    {
        switch (m.Msg)
        {
            case WM_NCCALCSIZE when m.WParam != IntPtr.Zero:
                if (IsZoomed(Handle))
                {   // agrandie : Windows déborde de l'écran de l'épaisseur du cadre ; on la ramène dans la zone de travail
                    var p = System.Runtime.InteropServices.Marshal.PtrToStructure<NCCALCSIZE_PARAMS>(m.LParam);
                    var mon = MonitorFromWindow(Handle, 2); var mi = new MONITORINFO { cbSize = System.Runtime.InteropServices.Marshal.SizeOf<MONITORINFO>() };
                    if (GetMonitorInfo(mon, ref mi)) p.r0 = mi.rcWork;
                    System.Runtime.InteropServices.Marshal.StructureToPtr(p, m.LParam, false);
                }
                m.Result = IntPtr.Zero; return;
            case WM_NCHITTEST:
                m.Result = (IntPtr)HitTest(m.LParam); return;
            case 0x0214 when RatioLock && (mpv?.Aspect ?? 0) > 0 && !full:   // WM_SIZING : proportions de la vidéo gardées
            {
                double a = mpv!.Aspect; var r = System.Runtime.InteropServices.Marshal.PtrToStructure<RECT>(m.LParam); int edge = m.WParam.ToInt32();
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (edge == 3 || edge == 6) { int nw = (int)Math.Round(h * a); r.Right = r.Left + nw; }      // haut / bas : la largeur suit
                else { int nh = (int)Math.Round(w / a); if (edge == 3 || edge == 4 || edge == 5) r.Top = r.Bottom - nh; else r.Bottom = r.Top + nh; }
                System.Runtime.InteropServices.Marshal.StructureToPtr(r, m.LParam, false); m.Result = (IntPtr)1; return;
            }
            // redimensionnement à la souris : pendant le geste, la vidéo suit seulement le calcul fait ici (les positions de la
            // page, en retard d'une image ou deux, la faisaient sauter) ; à la fin, la page reprend la main
            case 0x0231: Sizing = true; break;
            case 0x0232: Sizing = false; BeginInvoke(() => { mpv?.Place(); mpv?.FitChild(); }); break;
            case WM_SETCURSOR:
                if ((m.LParam.ToInt64() & 0xFFFF) == HTCLIENT && comp != null) { SetCursor(CurNow()); m.Result = (IntPtr)1; return; }
                break;
        }
        if (comp != null && ((m.Msg >= WM_MOUSEFIRST && m.Msg <= WM_MOUSELAST) || m.Msg == WM_MOUSELEAVE)) { ForwardMouse(ref m); return; }
        base.WndProc(ref m);
    }

    int HitTest(IntPtr lp)
    {
        int sx = (short)(lp.ToInt64() & 0xFFFF), sy = (short)((lp.ToInt64() >> 16) & 0xFFFF);
        var pt = new POINT { X = sx, Y = sy }; ScreenToClient(Handle, ref pt);
        if (!full && !IsZoomed(Handle) && WindowState != FormWindowState.Maximized)   // plein écran : pas de bord de redimensionnement (curseur double flèche qui restait au bord, même caché)
        {
            uint dpi = GetDpiForWindow(Handle); int b = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
            bool l = pt.X < b, r = pt.X >= ClientSize.Width - b, t = pt.Y < b, bo = pt.Y >= ClientSize.Height - b;
            if (t && l) return HTTOPLEFT; if (t && r) return HTTOPRIGHT; if (bo && l) return HTBOTTOMLEFT; if (bo && r) return HTBOTTOMRIGHT;
            if (l) return HTLEFT; if (r) return HTRIGHT; if (t) return HTTOP; if (bo) return HTBOTTOM;
        }
        if (comp != null)
        {   // zone de la page marquée « app-region: drag » (barre du haut) : déplacement de la fenêtre
            try { if (comp.GetNonClientRegionAtPoint(new Point(pt.X, pt.Y)) == CoreWebView2NonClientRegionKind.Caption) return HTCAPTION; } catch { }
        }
        return HTCLIENT;
    }

    void ForwardMouse(ref Message m)
    {
        long wp = m.WParam.ToInt64(), lp = m.LParam.ToInt64();
        var kind = (CoreWebView2MouseEventKind)m.Msg;
        if (m.Msg == WM_MOUSELEAVE) { tracking = false; comp.SendMouseInput(CoreWebView2MouseEventKind.Leave, 0, 0, Point.Empty); m.Result = IntPtr.Zero; return; }
        var pt = new POINT { X = (short)(lp & 0xFFFF), Y = (short)((lp >> 16) & 0xFFFF) };
        uint data = 0;
        if (m.Msg == WM_MOUSEWHEEL || m.Msg == WM_MOUSEHWHEEL) { ScreenToClient(Handle, ref pt); data = unchecked((uint)(short)((wp >> 16) & 0xFFFF)); }
        else if (m.Msg >= 0x20B && m.Msg <= 0x20D) data = (uint)((wp >> 16) & 0xFFFF);
        var keys = (CoreWebView2MouseEventVirtualKeys)(wp & 0xFFFF);
        if (m.Msg == 0x200 && !tracking) { var t = new TRACKMOUSEEVENT { cbSize = System.Runtime.InteropServices.Marshal.SizeOf<TRACKMOUSEEVENT>(), dwFlags = 2, hwndTrack = Handle }; tracking = TrackMouseEvent(ref t); }
        bool down = m.Msg == 0x201 || m.Msg == 0x204 || m.Msg == 0x207 || m.Msg == 0x20B, up = m.Msg == 0x202 || m.Msg == 0x205 || m.Msg == 0x208 || m.Msg == 0x20C;
        if (down) SetCapture(Handle);
        try { comp.SendMouseInput(kind, keys, data, new Point(pt.X, pt.Y)); } catch { }
        if (up && (wp & 0x73) == 0) ReleaseCapture();
        m.Result = IntPtr.Zero;
    }

    // ---------- démarrage : serveur local (torrents, conversion), couche de composition, page
    protected override async void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // Windows 11 : coins arrondis et liseré fin autour de la fenêtre (Windows les retire de lui-même quand elle est agrandie)
        Frame(true);
        // animations de Windows coupées pour cette fenêtre : passer de « agrandie » au plein écran (et retour) la faisait
        // « zoomer » en transparence ; ça coupe aussi celles de réduire / agrandir (passage direct)
        try { int off = 1; DwmSetWindowAttribute(Handle, 3, ref off, 4); } catch { }
        try { await Init(); }
        catch (Exception ex) { MessageBox.Show(this, "Démarrage impossible : " + ex.Message, "Lecteur", MessageBoxButtons.OK, MessageBoxIcon.Error); }
    }

    async Task Init()
    {
        if (!Program.Portable) Storage.MigrateFromElectron(Path.Combine(DataDir, "WebView2"));
        backend = new Backend();
        var portTask = backend.StartAsync();

        dcomp = CreateDevice();
        dcomp.CreateTargetForHwnd(Handle, true, out target);   // au-dessus du cadre vidéo
        dcomp.CreateVisual(out root);
        target.SetRoot(root);
        dcomp.Commit();

        var opts = new CoreWebView2EnvironmentOptions("--disable-web-security --allow-running-insecure-content --autoplay-policy=no-user-gesture-required "
            + "--enable-blink-features=AudioVideoTracks --disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,LocalNetworkAccessChecks");
        var env = webEnv = await CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"), opts);
        comp = await env.CreateCoreWebView2CompositionControllerAsync(Handle);
        comp.RootVisualTarget = root;
        dcomp.Commit();
        comp.DefaultBackgroundColor = Color.Transparent;
        comp.Bounds = new Rectangle(Point.Empty, ClientSize);
        comp.IsVisible = true;
        /* curseur demandé par la page : curseur de Windows (flèche, main…) chargé par son numéro ; curseur propre copié (celui de
           WebView2 peut être libéré ensuite : la copie gardée servait de curseur invalide, donc invisible) ; aucun (caché par la
           page, inactivité en plein écran) : caché, jusqu'à ce que la page en redemande un */
        comp.CursorChanged += (s, a) => { try { sysCur = (int)comp.SystemCursorId; var h = comp.Cursor; if (cursor != IntPtr.Zero) DestroyCursor(cursor);
            cursor = sysCur == 0 && h != IntPtr.Zero ? CopyIcon(h) : IntPtr.Zero; SetCursor(CurNow()); } catch { } };
        web = comp.CoreWebView2;
        web.Settings.IsNonClientRegionSupportEnabled = true;
        web.Settings.IsStatusBarEnabled = false;
        web.Settings.IsZoomControlEnabled = false;

        string remux = "";
        try { int port = await portTask; if (port > 0) remux = "http://127.0.0.1:" + port; } catch { }
        string shim;
        using (var st = typeof(MainForm).Assembly.GetManifestResourceStream("shim.js")!) using (var rd = new StreamReader(st)) shim = rd.ReadToEnd();
        var cfg = new JsonObject { ["remux"] = remux, ["version"] = "natif " + string.Join(".", Application.ProductVersion.Split('+')[0].Split('.').Take(4)), ["mpv"] = mpv.Available, ["portable"] = Program.Portable, ["upd"] = Updater.State.DeepClone() };
        await web.AddScriptToExecuteOnDocumentCreatedAsync(shim.Replace("__CFG__", cfg.ToJsonString()));

        web.WebMessageReceived += (s, a) => { try { OnMessage(a.TryGetWebMessageAsString()); } catch { } };
        // mises à jour : état envoyé à la page (Paramètres, bandeau « version prête »)
        Updater.Changed += st =>
        {
            Post(new JsonObject { ["t"] = "upd", ["st"] = st.DeepClone() });
        };
        Updater.Start();
        // vers les serveurs IPTV : sans les en-têtes propres aux pages web (Origin, Referer), comme une appli de lecture
        web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        web.WebResourceRequested += (s, a) =>
        {
            try
            {
                var u = a.Request.Uri;
                // relais de l'appli : il n'accepte que les demandes venant du site (comme dans l'appli Electron)
                if (u.StartsWith("https://planning-gcal.")) a.Request.Headers.SetHeader("Origin", "https://franceinfoplanning.com");
                else if (!OWN.IsMatch(u) && !u.StartsWith("http://127.0.0.1"))
                {
                    a.Request.Headers.RemoveHeader("Origin"); a.Request.Headers.RemoveHeader("Referer");
                    // serveurs IPTV : l'appli se présente sous son vrai nom (lecteur IPTV), pas comme un navigateur web
                    if (IPTV.IsMatch(u)) a.Request.Headers.SetHeader("User-Agent", UA);
                }
            }
            catch { }
        };
        web.NewWindowRequested += (s, a) => { a.Handled = true; OpenExternal(a.Uri); };
        web.ContainsFullScreenElementChanged += (s, a) => SetFull(web.ContainsFullScreenElement);
        // page redemandée au site à chaque lancement (jamais une ancienne copie gardée en cache)
        web.NavigateWithWebResourceRequest(env.CreateWebResourceRequest(PAGE, "GET", null, "Cache-Control: no-cache\r\nPragma: no-cache"));
        comp.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
    }

    // ---------- messages de la page (window.desktop, voir shim.js)
    void OnMessage(string json)
    {
        var m = JsonNode.Parse(json)!.AsObject();
        string t = (string)m["t"]!;
        switch (t)
        {
            case "win":
                var a = (string)m["a"]!;
                if (a == "min") WindowState = FormWindowState.Minimized;
                else if (a == "max") WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                else if (a == "close") Close();
                else if (a == "hold" || a == "hold1") { mpv?.Hold(250); Veil(true); }   // hold1 : entrée en pleine fenêtre
                else if (a == "hold0") { mpv?.Hold(250); Veil(false); }   // sortie
                else if (a == "ratio1") { RatioLock = true; FitRatio(); }   // pleine fenêtre : fenêtre aux proportions de la vidéo
                else if (a == "ratio0") RatioLock = false;
                else if (a == "cur0" || a == "cur1") { pageHide = a == "cur0"; SetCursor(CurNow()); }   // curseur caché par la page (souris immobile sur la vidéo) / remontré   // la page change de mise en page (plein écran) : la coque garde la vidéo en place
                break;
            case "mpvPlay":
                var id = (int)m["id"]!; var o = m["o"]!.AsObject();
                _ = mpv.PlayAsync(o).ContinueWith(x => Reply(id, x.IsCompletedSuccessfully ? x.Result : new JsonObject { ["error"] = "mpv" }), TaskScheduler.FromCurrentSynchronizationContext());
                break;
            case "mpvStop": mpv.Stop(); break;
            case "mpvRect": mpv.Rect(m["r"] as JsonObject); break;
            case "mpvCmd": mpv.Cmd(m["a"] as JsonArray); break;
            case "vpn": Post(new JsonObject { ["t"] = "vpn", ["v"] = Vpn((string)m["pat"] ?? "") }); break;
            case "vlc": Reply((int)m["id"]!, OpenVlc((string)m["url"], (string)m["name"])); break;
            case "fs": SetFull(!full); break;
            case "upd": Updater.CheckNow(this, (bool?)m["auto"] == true); break;
            case "updGet": Post(new JsonObject { ["t"] = "upd", ["st"] = Updater.State.DeepClone() }); break;   // page (re)chargée : état actuel
            case "yt": YtLogin(); break;
        }
    }
    /* Connexion à YouTube (bandes-annonces) : derrière un VPN, YouTube demande souvent de se connecter. Page de connexion
       Google dans une petite fenêtre, même profil que la page (le compte sert ensuite à ses lecteurs YouTube) ; fermée et page
       prévenue une fois revenu sur YouTube. */
    async void YtLogin()
    {
        if (ytWin != null && !ytWin.IsDisposed) { ytWin.Activate(); return; }
        if (webEnv == null) return;
        bool ok = false;
        var w = ytWin = new Form { Text = "Connexion à YouTube", Width = 520, Height = 760, StartPosition = FormStartPosition.CenterParent, Icon = Icon, ShowInTaskbar = false };
        var wv = new Microsoft.Web.WebView2.WinForms.WebView2 { Dock = DockStyle.Fill };
        w.Controls.Add(wv);
        w.FormClosed += (s, e) => { ytWin = null; Post(new JsonObject { ["t"] = "yt", ["st"] = new JsonObject { ["ok"] = ok } }); };
        w.Show(this);
        try
        {
            await wv.EnsureCoreWebView2Async(webEnv);
            var cw = wv.CoreWebView2;
            cw.NewWindowRequested += (s, e) => { e.Handled = true; cw.Navigate(e.Uri); };
            void Check(string u) { if (!ok && Regex.IsMatch(u ?? "", @"^https://(www|m)\.youtube\.com/?(\?|#|$|feed/|index)", RegexOptions.IgnoreCase)) { ok = true; BeginInvoke(async () => { await Task.Delay(300); try { w.Close(); } catch { } }); } }
            cw.SourceChanged += (s, e) => Check(cw.Source);
            cw.NavigationCompleted += (s, e) => Check(cw.Source);
            cw.Navigate("https://accounts.google.com/ServiceLogin?service=youtube&hl=fr&continue=" + Uri.EscapeDataString("https://www.youtube.com/signin?action_handle_signin=true&app=desktop&hl=fr&next=%2F"));
        }
        catch { try { w.Close(); } catch { } }
    }
    void Reply(int id, JsonNode v) => Post(new JsonObject { ["t"] = "res", ["id"] = id, ["v"] = v });
    public void Post(JsonObject o) { if (IsDisposed) return; if (InvokeRequired) { BeginInvoke(() => Post(o)); return; } try { web?.PostWebMessageAsJson(o.ToJsonString()); } catch { } }

    // conversion des coordonnées de la page (pixels CSS) en pixels de la fenêtre
    public double Scale => (comp?.RasterizationScale ?? 1.0) * (comp?.ZoomFactor ?? 1.0);

    // VPN actif : une carte réseau de VPN allumée (même règle que l'appli Electron)
    static readonly Regex VPN = new(@"cyberghost|wireguard|wintun|openvpn|tap-windows|\btap\b|\btun\b|vpn|nordlynx|nordwhisper|proton|mullvad|surfshark", RegexOptions.IgnoreCase);
    static JsonObject Vpn(string pat)
    {
        Regex re = VPN; if (!string.IsNullOrWhiteSpace(pat)) re = new Regex(Regex.Escape(pat), RegexOptions.IgnoreCase);
        var all = new JsonArray(); var hits = new JsonArray(); var descs = new JsonArray(); string hit = "";
        try
        {
            foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (n.OperationalStatus != OperationalStatus.Up || n.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                all.Add(n.Name);
                if (re.IsMatch(n.Name) || re.IsMatch(n.Description)) { if (hit == "") hit = n.Name; hits.Add(n.Name); descs.Add(n.Description); }   // CyberGhost : parfois deux cartes
            }
        }
        catch { }
        return new JsonObject { ["on"] = hit != "", ["name"] = hit, ["hits"] = hits, ["descs"] = descs, ["all"] = all, ["pat"] = pat };
    }

    static bool OpenVlc(string url, string name)
    {
        if (url == null || !Regex.IsMatch(url, "^https?://", RegexOptions.IgnoreCase)) return false;
        foreach (var d in new[] { Environment.GetEnvironmentVariable("ProgramFiles"), Environment.GetEnvironmentVariable("ProgramFiles(x86)"), Environment.GetEnvironmentVariable("ProgramW6432") })
        {
            if (string.IsNullOrEmpty(d)) continue; var f = Path.Combine(d, "VideoLAN", "VLC", "vlc.exe");
            if (File.Exists(f)) { try { var psi = new ProcessStartInfo(f) { UseShellExecute = false }; psi.ArgumentList.Add("--http-reconnect"); psi.ArgumentList.Add(url); psi.ArgumentList.Add(":meta-title=" + (name ?? "")); psi.ArgumentList.Add(":network-caching=10000"); Process.Start(psi); return true; } catch { return false; } }
        }
        return false;
    }
    // SensCritique : toujours dans Edge (où l'utilisateur est connecté), quel que soit le navigateur par défaut ; le reste : navigateur par défaut
    static void OpenExternal(string url) { try { if (!Regex.IsMatch(url ?? "", "^https?://", RegexOptions.IgnoreCase)) return;
        if (Regex.IsMatch(url, "^https?://([a-z0-9-]+\\.)*senscritique\\.com(/|$)", RegexOptions.IgnoreCase)) { try { Process.Start(new ProcessStartInfo("microsoft-edge:" + url) { UseShellExecute = true }); return; } catch { } }
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { } }

    // ---------- plein écran (F11 ou double-clic sur le lecteur : demandé par la page)
    bool full; Rectangle normalBounds, prevVideo; FormWindowState fullPrev;
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT min, max; public RECT normal; }
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
    void SetPlacement(Rectangle normal, bool max)
    {
        var wp = new WINDOWPLACEMENT { length = System.Runtime.InteropServices.Marshal.SizeOf<WINDOWPLACEMENT>(), showCmd = max ? 3 : 1,
            normal = new RECT { Left = normal.Left, Top = normal.Top, Right = normal.Right, Bottom = normal.Bottom } };
        try { SetWindowPlacement(Handle, ref wp); } catch { Bounds = normal; WindowState = max ? FormWindowState.Maximized : FormWindowState.Normal; }
    }
    /* Voile : pendant un changement de mise en page (plein écran, pleine fenêtre), la page garde une image ou deux son ancienne
       taille (des morceaux de page et de lecteur apparaissaient par-dessus la vidéo). La page est retirée de l'affichage (elle
       continue de vivre, clavier compris) et la vidéo remplit la fenêtre ; elle revient dès qu'elle s'est redessinée à la
       nouvelle taille, puis la vidéo reprend sa place. */
    // big : la vidéo remplit la fenêtre pendant le voile (entrée en plein écran / pleine fenêtre) ; sinon elle reste où elle est
    // (sortie : le fond de la fenêtre a la couleur de la page, la vidéo va directement à sa place, sans étape intermédiaire)
    public bool Veiled; bool veilBig; Rectangle preVeil; long veilAt, sizeAt; System.Windows.Forms.Timer veilT;
    void Veil(bool big)
    {
        if (comp == null || target == null || mpv == null || !Video.Visible) { Reveal(); return; }
        veilAt = Environment.TickCount64; veilBig = big;
        if (!Veiled) { preVeil = Video.Bounds; Veiled = true; try { target.SetRoot(null!); dcomp.Commit(); } catch { } }
        if (big) { var fb = new Rectangle(Point.Empty, ClientSize); if (Video.Bounds != fb) { Video.Bounds = fb; mpv.FitChild(); } }
        if (veilT == null)
        {
            veilT = new System.Windows.Forms.Timer { Interval = 10 };
            veilT.Tick += (s, e) =>
            {
                long now = Environment.TickCount64;
                if (now - veilAt < 20 || (!(mpv?.PageSettled(sizeAt, 25) ?? true) && now - veilAt < 700)) return;
                Unveil();
            };
        }
        veilT.Start();
    }
    void Unveil()
    {
        veilT?.Stop(); if (!Veiled) return; Veiled = false;
        // la vidéo va d'abord à sa place (position déjà donnée par la page à sa nouvelle taille), la page revient par-dessus
        // une image plus tard : on ne voit jamais la vidéo à une taille intermédiaire
        mpv?.Release();
        var t = new System.Windows.Forms.Timer { Interval = 10 }; t.Tick += (s, e) => { t.Stop(); t.Dispose(); try { target.SetRoot(root); dcomp.Commit(); } catch { } Reveal(); }; t.Start();
    }
    // la page, rendue invisible par elle-même pendant le changement, revient en fondu
    void Reveal() => Post(new JsonObject { ["t"] = "mpv", ["st"] = new JsonObject { ["reveal"] = true } });
    void SetFull(bool on)
    {
        if (on == full) return; full = on;
        if (on && Video.Visible) prevVideo = Veiled ? preVeil : Video.Bounds;   // place d'avant (la page a pu déjà demander le voile)
        Veil(on);
        // pendant le changement : la vidéo est placée par la coque (plein écran : tout l'écran ; retour : sa place d'avant),
        // les positions envoyées par la page pendant sa nouvelle mise en page sont ignorées un instant
        mpv?.Hold(150);
        if (mpv != null) { mpv.Full = on; mpv.ExitPending = !on; }
        Frame(!on);
        _ = Task.Run(async () => { foreach (var ms in new[] { 100, 400 }) { await Task.Delay(ms); FocusPage(); } });   // clavier gardé par la page (F de nouveau)
        if (on)
        {
            fullPrev = WindowState; normalBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowState = FormWindowState.Normal; Bounds = Screen.FromControl(this).Bounds;
            if (Video.Visible) { Video.Bounds = new Rectangle(Point.Empty, ClientSize); mpv?.FitChild(); }
        }
        else
        {
            // agrandie avant : d'abord exactement la zone de travail de l'écran (même zone utile qu'agrandie : la page ne bouge pas),
            // puis agrandie (même taille : pas d'animation de Windows), et enfin sa taille « normale » d'avant gardée pour plus tard
            if (fullPrev == FormWindowState.Maximized) { Bounds = Screen.FromControl(this).WorkingArea; WindowState = FormWindowState.Maximized; SetPlacement(normalBounds, true); }
            else { Bounds = normalBounds; WindowState = fullPrev; }
            if (Video.Visible && prevVideo.Width > 0) { Video.Bounds = prevVideo; mpv?.FitChild(); }
        }
        Post(new JsonObject { ["t"] = "win", ["st"] = new JsonObject { ["max"] = WindowState == FormWindowState.Maximized, ["full"] = full } });
    }

    Size lastClient, moveSize;
    /* Pleine fenêtre (lecteur seul dans la fenêtre) : la fenêtre garde les proportions de la vidéo, à l'ouverture et quand on
       tire un bord (plus de bandes noires) */
    public bool RatioLock;
    public void FitRatio()
    {
        if (IsDisposed) return; if (InvokeRequired) { BeginInvoke(FitRatio); return; }
        double a = mpv?.Aspect ?? 0; if (!RatioLock || a <= 0 || full || WindowState != FormWindowState.Normal) return;
        int h = (int)Math.Round(Width / a); if (Math.Abs(h - Height) > 1) Height = Math.Max(MinimumSize.Height, h);
    }
    public bool Sizing;
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        // plein écran : la vidéo occupe toujours toute la fenêtre, à chaque étape du changement de taille (sinon elle restait
        // décalée, à la place qu'elle avait à côté de la liste, le temps que la page se remette en page)
        if (Video.Visible && mpv != null && mpv.Full && !mpv.FullSide) { var fb = new Rectangle(Point.Empty, ClientSize); if (Video.Bounds != fb) { Video.Bounds = fb; mpv.FitChild(); } }
        // pendant qu'on tire un bord : le lecteur = la fenêtre moins les marges fixes de la page (liste, barres), calculé ici à
        // chaque mouvement sans attendre la page ; l'image reste aux proportions de la vidéo (cadre intérieur, voir VideoPanel)
        else if (Sizing)
        {
            if (Video.Visible && mpv != null) { var b = mpv.SizingBounds(); if (b.Width > 0 && Video.Bounds != b) { Video.Bounds = b; mpv.FitChild(); } }
        }
        else if (Video.Visible && !(mpv?.Holding ?? false) && lastClient.Width > 0 && lastClient.Height > 0 && ClientSize.Width > 0 && ClientSize != lastClient)
        {
            /* autre changement de taille (agrandir, ancrage…) : la liste, les panneaux et la barre du bas gardent leur taille, seul
               le lecteur grandit de la différence, en attendant la position exacte de la page. Mini lecteur (petit, collé en bas
               à droite) : il suit le coin sans changer de taille. */
            int dW = ClientSize.Width - lastClient.Width, dH = ClientSize.Height - lastClient.Height; var v = Video.Bounds;
            bool mini = v.Width < lastClient.Width * 0.6 && lastClient.Width - v.Right < 60 && lastClient.Height - v.Bottom < 60;
            Video.Bounds = mini ? new Rectangle(v.X + dW, v.Y + dH, v.Width, v.Height)
                : new Rectangle(v.X, v.Y, Math.Max(1, v.Width + dW), Math.Max(1, v.Height + dH));
            mpv?.FitChild();
        }
        if (ClientSize != lastClient) sizeAt = Environment.TickCount64;
        if (Veiled && veilBig && Video.Visible) { var vb = new Rectangle(Point.Empty, ClientSize); if (Video.Bounds != vb) { Video.Bounds = vb; mpv?.FitChild(); } }
        if (ClientSize.Width > 0) lastClient = ClientSize;

        if (comp != null) comp.Bounds = new Rectangle(Point.Empty, ClientSize);
        bool max = WindowState == FormWindowState.Maximized;
        if (max != wasMax) { wasMax = max; Post(new JsonObject { ["t"] = "win", ["st"] = new JsonObject { ["max"] = max, ["full"] = full } }); }
        if (WindowState != FormWindowState.Minimized) lastState = WindowState;
        mpv?.Place();
    }
    protected override void OnMove(EventArgs e) { base.OnMove(e); try { comp?.NotifyParentWindowPositionChanged(); } catch { } }
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int v, int size);
    // coins arrondis et liseré (Windows 11) ; retirés en plein écran (la fenêtre y garde l'état « normal », Windows ne le fait pas seul)
    void Frame(bool on) { try { int round = on ? 2 : 1; DwmSetWindowAttribute(Handle, 33, ref round, 4); int col = on ? 0x003A3A38 : unchecked((int)0xFFFFFFFE); DwmSetWindowAttribute(Handle, 34, ref col, 4); } catch { } }
    // clavier rendu à la page (la fenêtre vidéo de mpv le prend en s'ouvrant : F, espace, flèches ne marchaient qu'après un clic)
    public void FocusPage()
    {
        if (IsDisposed) return; if (InvokeRequired) { BeginInvoke(FocusPage); return; }
        try
        {
            // fenêtre de mpv désactivée : elle ne peut plus prendre le clavier (la souris passe déjà au travers)
            for (IntPtr h = Natif.FindWindowEx(Video.Inner.Handle, IntPtr.Zero, null, null); h != IntPtr.Zero; h = Natif.FindWindowEx(Video.Inner.Handle, h, null, null)) Natif.EnableWindow(h, false);
            if (Form.ActiveForm == this || ContainsFocus) { Natif.SetFocus(Handle); comp?.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); }
        }
        catch { }
    }
    protected override void OnActivated(EventArgs e) { base.OnActivated(e); try { comp?.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); } catch { } Updater.Auto(); }
    /* Fermeture en deux temps : la page enregistre d'abord ce qui est en cours (position du film, Reprendre), puis le
       navigateur intégré est fermé proprement et on attend qu'il ait écrit ses données sur le disque ; sinon les
       dernières modifications (gardées en mémoire quelques secondes par Chromium) sont perdues. 4 s au plus. */
    bool closeReady;
    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        if (!closeReady && web != null && webEnv != null)
        {
            e.Cancel = true; closeReady = true;
            try { await Task.WhenAny(web.ExecuteScriptAsync("window.appClosing && window.appClosing()"), Task.Delay(1500)); } catch { }
            try { await Task.WhenAny(web.ExecuteScriptAsync("1"), Task.Delay(500)); } catch { }
            mpv.Stop();
            var gone = new TaskCompletionSource();
            try { webEnv.BrowserProcessExited += (s2, a2) => gone.TrySetResult(); comp?.Close(); comp = null; web = null; } catch { gone.TrySetResult(); }
            await Task.WhenAny(gone.Task, Task.Delay(4000));
            BeginInvoke(Close); return;
        }
        SaveBounds(); mpv.Stop(); backend?.Stop(Updater.Pending); Updater.InstallOnExit(); base.OnFormClosing(e);
    }

    // ---------- taille et position gardées d'une fois sur l'autre
    string StateFile => Path.Combine(DataDir, "fenetre.json");
    void LoadBounds()
    {
        Size = new Size(1400, 860);
        try
        {
            var j = JsonNode.Parse(File.ReadAllText(StateFile))!.AsObject();
            var b = new Rectangle((int)j["x"]!, (int)j["y"]!, (int)j["w"]!, (int)j["h"]!);
            var wa = Screen.FromRectangle(b).WorkingArea;
            if (b.Width >= 480 && b.Height >= 520 && wa.IntersectsWith(b)) Bounds = b; else CenterToScreen();
            if ((bool?)j["max"] == true) WindowState = FormWindowState.Maximized;
        }
        catch { StartPosition = FormStartPosition.CenterScreen; }
    }
    void SaveBounds()
    {
        try
        {
            var b = full ? normalBounds : WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            // fermée en plein écran : l'état d'avant le plein écran (agrandie ou non) est celui gardé pour la prochaine ouverture
            bool max = full ? fullPrev == FormWindowState.Maximized : WindowState == FormWindowState.Maximized;
            File.WriteAllText(StateFile, new JsonObject { ["x"] = b.X, ["y"] = b.Y, ["w"] = b.Width, ["h"] = b.Height, ["max"] = max }.ToJsonString());
        }
        catch { }
    }
}
