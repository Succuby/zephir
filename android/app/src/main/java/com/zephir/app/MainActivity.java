package com.zephir.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Zephir for Android: a thin, locked-down shell around the Zephir web client.
 *
 * - Screenshots and the recent-apps preview are blocked (FLAG_SECURE).
 * - Nothing is cached: the WebView runs with no HTTP cache and is wiped on exit.
 *   Messages only ever exist in the page's memory.
 * - The only thing kept on the phone is the server address (here) and this
 *   device's encryption keys (in the WebView's IndexedDB, created by the page).
 * - No VPN inside: the server is reached over its public Tailscale Funnel address.
 */
public class MainActivity extends Activity {
    private static final int GREEN = Color.rgb(0, 255, 102);
    private static final int DIM = Color.rgb(136, 136, 136);
    private static final int PICK_FILE = 41;
    private static final Pattern URL_RE = Pattern.compile("https://[^\\s\"'<>]+");

    private FrameLayout root;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private SharedPreferences prefs;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        prefs = getSharedPreferences("zephir", MODE_PRIVATE);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        applyInsets(root);
        setContentView(root);

        web = buildWebView();
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }

        if (!handleIntent(getIntent())) {
            String server = prefs.getString("server", null);
            if (server != null) web.loadUrl(server + "/");
            else showSetup(null);
        }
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

    private WebView buildWebView() {
        WebView w = new WebView(this);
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
        s.setUserAgentString(s.getUserAgentString() + " ZephirApp/0.1.0");
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(false); // don't send visited URLs to Google
        CookieManager.getInstance().setAcceptCookie(false);
        WebView.setWebContentsDebuggingEnabled(false);

        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if ("zephir".equals(u.getScheme())) { handleZephirUri(u); return true; }
                String server = prefs.getString("server", null);
                if (server != null && originOf(u).equals(server)) return false;
                openExternally(u);
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) {
                    showSetup("Can't reach " + prefs.getString("server", "the server") + ". Is the host PC on and Zephir running?");
                }
            }
        });

        w.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                try {
                    startActivityForResult(Intent.createChooser(pick, "Attach"), PICK_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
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

    /** Remember the server this link belongs to and open it. */
    private void openLink(String url) {
        Uri u = Uri.parse(url);
        if (!"https".equals(u.getScheme()) || u.getHost() == null) {
            showSetup("That doesn't look like a Zephir link. It should start with https://");
            return;
        }
        prefs.edit().putString("server", originOf(u)).apply();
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
    @Override
    public void onBackPressed() {
        goBack();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.stopLoading();
            web.clearCache(true);
            web.clearFormData();
            web.clearHistory();
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
