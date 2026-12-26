package com.zephir.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Zephir for Android: a thin, locked-down shell around the Zephir web client.
 *
 * - Screenshots and the recent-apps preview are blocked (FLAG_SECURE).
 * - Nothing is cached: the WebView runs with no HTTP cache and is wiped on Quit.
 *   Messages only ever exist in the page's memory.
 * - The page outlives this screen: KeepAlive holds the process so new messages
 *   can ring. Quit (in the ongoing notification) ends it and wipes the page.
 * - The only thing kept on the phone is the server address (here) and this
 *   device's encryption keys (in the WebView's IndexedDB, created by the page).
 * - No VPN inside: the server is reached over its public Tailscale Funnel address.
 */
public class MainActivity extends Activity {
    private static final int GREEN = Color.rgb(0, 255, 102);
    private static final int DIM = Color.rgb(136, 136, 136);
    private static final int PICK_FILE = 41;
    private static final int ASK_NOTIFY = 42;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Pattern URL_RE = Pattern.compile("https://[^\\s\"'<>]+");

    private static final Pattern INVITE_RE = Pattern.compile("/[jg]/[^/]+/?$");

    private FrameLayout root;
    // One page per process, shared by this screen and KeepAlive (main thread only).
    private static WebView web;
    private static MainActivity current;
    private static volatile boolean foreground;
    private static boolean connected;    // the page has logged in to its server
    private static boolean retryPending;

    private ValueCallback<Uri[]> fileCallback;
    private SharedPreferences prefs;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        prefs = prefs(this);
        current = this;

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        applyInsets(root);
        setContentView(root);

        boolean running = web != null;
        attachPage();

        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }

        if (!handleIntent(getIntent())) {
            String server = prefs.getString("server", null);
            if (running) { /* already connected in the background */ }
            else if (server != null) web.loadUrl(server + "/");
            else showSetup(null);
        }
        askNotify(); // right away, whatever the server does
    }

    private void applyInsets(View v) {
        if (Build.VERSION.SDK_INT >= 30) {
            v.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets b = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                view.setPadding(b.left, b.top, b.right, b.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            v.setFitsSystemWindows(true);
        }
    }

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("zephir", MODE_PRIVATE);
    }

    /** Put the page (existing or new) on this screen. */
    private void attachPage() {
        if (web == null) web = buildWebView(getApplicationContext());
        ((MutableContextWrapper) web.getContext()).setBaseContext(this);
        if (web.getParent() != null) ((ViewGroup) web.getParent()).removeView(web);
        root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** Load the chat with no screen, e.g. after a reboot. */
    static void ensurePage(Context c) {
        if (web != null) return;
        String server = prefs(c).getString("server", null);
        if (server == null) return;
        web = buildWebView(c.getApplicationContext());
        web.loadUrl(server + "/");
    }

    static void runJs(String js) {
        MAIN.post(() -> { if (web != null) web.evaluateJavascript(js, null); });
    }

    /** Quit from the notification: close the screen and wipe the page. */
    static void quit() {
        if (current != null) current.finishAndRemoveTask();
        else destroyPage();
    }

    private static void destroyPage() {
        if (web == null) return;
        WebView w = web;
        web = null;
        connected = false;
        if (w.getParent() != null) ((ViewGroup) w.getParent()).removeView(w);
        w.stopLoading();
        w.clearCache(true);
        w.clearFormData();
        w.clearHistory();
        w.destroy();
    }

    /** What the chat page may ask of the phone. */
    private static class Bridge {
        private final Context app;
        Bridge(Context app) { this.app = app; }

        @JavascriptInterface
        public boolean isForeground() { return foreground; }

        @JavascriptInterface
        public void notify(String convId, String title) {
            if (convId == null || convId.length() > 100) return;
            String t = title == null ? "Zephir" : title.substring(0, Math.min(title.length(), 80));
            KeepAlive.notifyMessage(app, convId, t);
        }

        @JavascriptInterface
        public void clear(String convId) { if (convId != null) KeepAlive.clearMessage(app, convId); }

        /** The page is logged in and connected: start listening in the background. */
        @JavascriptInterface
        public void ready() { MAIN.post(() -> { connected = true; if (current != null && foreground) current.enableBackground(); }); }
    }

    private void enableBackground() {
        if (!KeepAlive.canNotify(this)) return;
        KeepAlive.start(this);
        askBattery();
    }

    /** Android shows this at most twice; after that it returns "denied" without a prompt. */
    private void askNotify() {
        if (Build.VERSION.SDK_INT < 33 || KeepAlive.canNotify(this)) return;
        requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIFY);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == ASK_NOTIFY && connected) enableBackground();
    }

    /** Asked once: without this, many phones cut the connection after a while. */
    private void askBattery() {
        if (prefs.getBoolean("askedBattery", false)) return;
        prefs.edit().putBoolean("askedBattery", true).apply();
        if (getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName())) return;
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException ignored) { }
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
        runJs("window.zephirResumed&&zephirResumed()");
        if (connected) enableBackground(); // e.g. alerts were just allowed in Settings
    }

    @Override
    protected void onPause() {
        foreground = false;
        super.onPause();
    }

    private static WebResourceResponse withAlerts(Context app, String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(15_000);
            c.setReadTimeout(15_000);
            c.setUseCaches(false);
            c.setInstanceFollowRedirects(false);
            if (c.getResponseCode() != 200) return null;
            ByteArrayOutputStream js = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) { copy(in, js); }
            try (InputStream in = app.getAssets().open("alerts.js")) { copy(in, js); }
            return new WebResourceResponse("application/javascript", "utf-8", new ByteArrayInputStream(js.toByteArray()));
        } catch (IOException e) {
            return null; // let the page load it normally
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static void copy(InputStream in, ByteArrayOutputStream out) throws IOException {
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
    }

    private static void noServer(WebView view) {
        if (view != web) return;
        connected = false;
        if (current != null) {
            current.showSetup("No Zephir server answered at " + current.prefs.getString("server", "that address")
                    + ". Check that the host PC is on and Zephir is running. If its address changed, open a new invite link.");
        } else if (!retryPending) {
            // Off screen (e.g. phone just booted, no network yet): keep trying.
            retryPending = true;
            MAIN.postDelayed(() -> {
                retryPending = false;
                if (web == view && current == null && !connected) view.loadUrl(prefs(view.getContext()).getString("server", "") + "/");
            }, 30_000);
        }
    }

    private static WebView buildWebView(Context app) {
        SharedPreferences prefs = prefs(app);
        WebView w = new WebView(new MutableContextWrapper(app));
        w.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false); // stay connected off screen
        w.addJavascriptInterface(new Bridge(app), "ZephirAlerts");
        w.setBackgroundColor(Color.BLACK);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);           // required: encryption runs in the page
        s.setDomStorageEnabled(true);           // required: IndexedDB holds this device's keys
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setGeolocationEnabled(false);
        s.setUserAgentString(s.getUserAgentString() + " ZephirApp/0.1.3");
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(false); // don't send visited URLs to Google
        CookieManager.getInstance().setAcceptCookie(false);
        WebView.setWebContentsDebuggingEnabled(false);

        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if ("zephir".equals(u.getScheme())) { if (current != null) current.handleZephirUri(u); return true; }
                String server = prefs.getString("server", null);
                if (server != null && (u.toString().equals(server) || u.toString().startsWith(server + "/"))) return false;
                if (current != null) current.openExternally(u);
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) noServer(view);
            }

            /** Something answered, but is it Zephir? The host may be off, or its address used by another app. */
            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript("/Zephir/.test(document.title)", ok -> {
                    if (view == web && "false".equals(ok)) noServer(view);
                });
            }

            /** Add our alert code to the page, so it does not depend on the server's version. */
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                String url = req.getUrl().toString();
                String server = prefs.getString("server", null);
                if (server == null || !url.equals(server + "/socket.io/socket.io.min.js")) return null;
                return withAlerts(app, url);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (view != web) return true;
                destroyPage();
                if (current != null) {
                    current.attachPage();
                    String server = prefs.getString("server", null);
                    if (server != null) web.loadUrl(server + "/");
                } else if (KeepAlive.isWanted(app)) ensurePage(app);
                return true;
            }
        });

        w.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                MainActivity a = current;
                if (a == null) return false;
                if (a.fileCallback != null) a.fileCallback.onReceiveValue(null);
                a.fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                try {
                    a.startActivityForResult(Intent.createChooser(pick, "Attach"), PICK_FILE);
                } catch (ActivityNotFoundException e) {
                    a.fileCallback = null;
                    return false;
                }
                return true;
            }
        });
        return w;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == PICK_FILE && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) result = new Uri[]{data.getData()};
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    /** Returns true if the intent carried an invite/server link that we opened. */
    private boolean handleIntent(Intent intent) {
        if (intent == null) return false;
        String conv = intent.getStringExtra(KeepAlive.EXTRA_CONV);
        if (conv != null) {
            intent.removeExtra(KeepAlive.EXTRA_CONV);
            hideSetup();
            runJs("window.zephirOpen&&zephirOpen(" + JSONObject.quote(conv) + ")");
            return false;
        }
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            return handleZephirUri(intent.getData());
        }
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String url = firstHttps(text);
            if (url != null) { openLink(url); return true; }
        }
        return false;
    }

    private boolean handleZephirUri(Uri u) {
        String url = u.getQueryParameter("u");
        if (url == null || !url.startsWith("https://")) return false;
        openLink(url);
        return true;
    }

    private static String firstHttps(String text) {
        if (text == null) return null;
        Matcher m = URL_RE.matcher(text);
        return m.find() ? m.group() : null;
    }

    private static String originOf(Uri u) {
        String o = u.getScheme() + "://" + u.getHost();
        if (u.getPort() != -1) o += ":" + u.getPort();
        return o;
    }

    /** Server address of an invite link: everything before /j/ or /g/ (Zephir may live under a path). */
    private static String serverOf(Uri u) {
        String path = u.getPath() == null ? "" : u.getPath();
        Matcher m = INVITE_RE.matcher(path);
        String base = m.find() ? path.substring(0, m.start()) : path;
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        return originOf(u) + base;
    }

    /** Remember the server this link belongs to and open it. */
    private void openLink(String url) {
        Uri u = Uri.parse(url);
        if (!"https".equals(u.getScheme()) || u.getHost() == null) {
            showSetup("That doesn't look like a Zephir link. It should start with https://");
            return;
        }
        prefs.edit().putString("server", serverOf(u)).apply();
        hideSetup();
        web.loadUrl(url);
    }

    private void openExternally(Uri u) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u));
        } catch (ActivityNotFoundException ignored) { }
    }

    // ---- native first-run / error screen -------------------------------------

    private View setupView;

    private void showSetup(String message) {
        hideSetup();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(Color.BLACK);
        box.setGravity(Gravity.CENTER_VERTICAL);
        int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);
        box.setClickable(true);

        TextView logo = text("ZEPHIR://", 26, GREEN);
        logo.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        box.addView(logo);
        box.addView(text("RAM-ONLY • END-TO-END ENCRYPTED • INVITE ONLY", 11, DIM));
        box.addView(space(20));
        box.addView(text(message != null ? message
                : "Zephir is invite only. Open the invite link someone sent you, or scan their group QR code with your camera, then tap \"Open in app\". You can also paste the link here.", 14,
                message != null ? Color.rgb(255, 176, 0) : Color.WHITE));
        box.addView(space(16));

        EditText input = new EditText(this);
        input.setHint("https://…  invite link");
        input.setHintTextColor(Color.rgb(85, 85, 85));
        input.setTextColor(GREEN);
        input.setTypeface(Typeface.MONOSPACE);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setBackgroundColor(Color.rgb(14, 14, 14));
        input.setPadding(dp(10), dp(10), dp(10), dp(10));
        box.addView(input);
        box.addView(space(12));

        Button open = button("OPEN");
        open.setOnClickListener(v -> {
            String url = firstHttps(input.getText().toString().trim());
            if (url != null) openLink(url);
            else input.setError("Paste the full https:// link");
        });
        box.addView(open);

        final String server = prefs.getString("server", null);
        if (server != null) {
            box.addView(space(10));
            Button retry = button("RETRY " + Uri.parse(server).getHost());
            retry.setOnClickListener(v -> { hideSetup(); web.loadUrl(server + "/"); });
            box.addView(retry);
        }
        if (!KeepAlive.canNotify(this)) {
            box.addView(space(10));
            Button alerts = button("TURN ON ALERTS");
            alerts.setOnClickListener(v -> startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())));
            box.addView(alerts);
        }

        setupView = box;
        root.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void hideSetup() {
        if (setupView != null) { root.removeView(setupView); setupView = null; }
    }

    private TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setTypeface(Typeface.MONOSPACE);
        return t;
    }

    private Button button(String label) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(GREEN);
        b.setTypeface(Typeface.MONOSPACE);
        b.setAllCaps(true);
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(Color.BLACK);
        bg.setStroke(dp(1), GREEN);
        b.setBackground(bg);
        return b;
    }

    private View space(int h) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, dp(h)));
        return v;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // ---- back & teardown ---------------------------------------------------

    private void goBack() {
        if (setupView != null && prefs.getString("server", null) != null) { hideSetup(); return; }
        if (web != null && web.canGoBack()) web.goBack();
        else finish();
    }

    @SuppressWarnings("deprecation")
    @android.annotation.SuppressLint("GestureBackNavigation") // Android 13+ uses the callback in onCreate
    @Override
    public void onBackPressed() {
        goBack();
    }

    @Override
    protected void onDestroy() {
        if (current == this) {
            current = null;
            foreground = false;
            if (web != null) {
                root.removeView(web);
                if (KeepAlive.isWanted(this) && KeepAlive.canNotify(this)) ((MutableContextWrapper) web.getContext()).setBaseContext(getApplicationContext());
                else destroyPage();
            }
        }
        super.onDestroy();
    }
}
