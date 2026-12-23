package fr.horlogemeteo;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.media.AudioManager;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;

import java.io.IOException;
import java.io.InputStream;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;

import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/**
 * Fullscreen clock: the web interface (assets/www) in a WebView, shown over the lock screen,
 * with a bridge (window.HorlogeAndroid) for what a web page cannot do on its own.
 */
public class MainActivity extends Activity {

    static volatile boolean inForeground;

    // The interface is served from the APK under an https origin (secure context:
    // localStorage, geolocation and https requests behave as on the web).
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/www/index.html";
    private static final int REQ_PERMISSIONS = 1;
    private static final int REQ_CALENDAR = 2;
    private static final int REQ_BLUETOOTH = 3;

    private WebView web;
    private BroadcastReceiver batteryReceiver;
    private Intent lastBattery;

    // "Only while charging over USB": close the app when the cable is pulled out (after a short
    // grace period), or after a while without a touch when it was opened without the cable.
    // Never while an alarm rings.
    private static final long CLOSE_AFTER_UNPLUG_MS = 5_000;
    private static final long CLOSE_WHEN_IDLE_MS = 2 * 60_000;
    private final Handler closer = new Handler(Looper.getMainLooper());
    private boolean closeArmed;
    private final Runnable closeApp = () -> {
        closeArmed = false;
        if (shouldCloseUnplugged()) finishAndRemoveTask();
    };
    private Boolean wiredCharging; // null until the first battery update after (re)opening
    private boolean ringing;
    private GeolocationPermissions.Callback pendingGeo;
    private String pendingGeoOrigin;
    private boolean permissionRequestRunning;
    private int volumeBeforeRing = -1;
    private final BleSensors sensors = new BleSensors();
    private final ExecutorService freeboxThread = Executors.newSingleThreadExecutor();
    private FreeboxClient freebox;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        App.createChannels(this);
        applyOrientation();
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);
        setContentView(web);
        hideSystemBars();
        keepClearOfCameraCutout();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false); // the alarm rings without a first tap
        s.setGeolocationEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        web.setWebViewClient(new AssetClient());
        web.setWebChromeClient(new Chrome());
        web.addJavascriptInterface(new Bridge(), "HorlogeAndroid");

        handleIntent(getIntent());
        web.loadUrl(START_URL);

        requestStartupPermissions();
        if (App.autoStart(this)) DockService.start(this);
        registerBack();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        long at = intent.getLongExtra(App.EXTRA_RING_AT, 0);
        if (at != 0) App.setPendingRing(this, at); // read by the page (consumePendingRing)
    }

    @Override
    protected void onResume() {
        super.onResume();
        inForeground = true;
        web.onResume();
        hideSystemBars();
        startBatteryUpdates();
        web.evaluateJavascript("window.onNativeResume && window.onNativeResume()", null);
    }

    @Override
    protected void onPause() {
        inForeground = false;
        closer.removeCallbacks(closeApp);
        closeArmed = false;
        wiredCharging = null;
        stopBatteryUpdates();
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        freeboxThread.shutdownNow();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    // ---------------------------------------------------------------- display

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }

    /** Keeps the page away from the camera hole (the app draws edge to edge). */
    private void keepClearOfCameraCutout() {
        if (Build.VERSION.SDK_INT < 30) return;
        web.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets cut = insets.getInsets(WindowInsets.Type.displayCutout());
            v.setPadding(cut.left, cut.top, cut.right, cut.bottom);
            return insets;
        });
    }

    private void registerBack() {
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::onBack);
        }
    }

    // Only reached on Android 12 and below: from 13 on, Back goes through registerBack().
    @SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        onBack();
    }

    /** Back: closes the settings if open, otherwise sends the clock to the background (kept alive). */
    private void onBack() {
        web.evaluateJavascript("!!(window.onNativeBack && window.onNativeBack())", handled -> {
            if (!"true".equals(handled)) moveTaskToBack(true);
        });
    }

    // ---------------------------------------------------------------- battery

    private void startBatteryUpdates() {
        if (batteryReceiver != null) return;
        batteryReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                lastBattery = intent;
                pushBattery();
            }
        };
        lastBattery = registerReceiver(batteryReceiver, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        pushBattery();
    }

    private void stopBatteryUpdates() {
        if (batteryReceiver == null) return;
        unregisterReceiver(batteryReceiver);
        batteryReceiver = null;
    }

    private void pushBattery() {
        Intent b = lastBattery;
        if (b == null) return;
        int level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
        int scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
        int plugType = b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
        boolean plugged = plugType != 0;
        boolean wired = plugged && plugType != BatteryManager.BATTERY_PLUGGED_WIRELESS; // cable (USB, charger, dock)
        Boolean wasWired = wiredCharging;
        wiredCharging = wired;
        boolean justUnplugged = Boolean.TRUE.equals(wasWired) && !wired;
        scheduleCloseUnplugged(justUnplugged ? CLOSE_AFTER_UNPLUG_MS : CLOSE_WHEN_IDLE_MS,
                wasWired == null || wasWired != wired);
        if (level < 0 || scale <= 0) return;
        web.evaluateJavascript("window.onNativeBattery && window.onNativeBattery("
                + (level / (double) scale) + "," + plugged + ")", null);
    }

    private boolean shouldCloseUnplugged() {
        return inForeground && !ringing && Boolean.FALSE.equals(wiredCharging) && App.closeUnplugged(this);
    }

    /** (Re)arms the closing timer, or cancels it when it no longer applies. */
    private void scheduleCloseUnplugged(long delayMs, boolean restart) {
        if (!shouldCloseUnplugged()) {
            closer.removeCallbacks(closeApp);
            closeArmed = false;
            return;
        }
        if (!restart && closeArmed) return;
        closer.removeCallbacks(closeApp);
        closer.postDelayed(closeApp, delayMs);
        closeArmed = true;
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        // Opened without the cable (e.g. to change the settings): stays open while it is used.
        if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) scheduleCloseUnplugged(CLOSE_WHEN_IDLE_MS, true);
        return super.dispatchTouchEvent(ev);
    }

    // ---------------------------------------------------------------- Freebox

    /** Client for the Freebox API; its access key is kept in a preference file left out of backups. */
    private synchronized FreeboxClient freebox() {
        if (freebox == null) {
            android.content.SharedPreferences p = getSharedPreferences("freebox", MODE_PRIVATE);
            FreeboxClient.Store store = new FreeboxClient.Store() {
                @Override public String get(String key) { return p.getString(key, null); }
                @Override public void put(String key, String value) {
                    if (value == null) p.edit().remove(key).apply();
                    else p.edit().putString(key, value).apply();
                }
            };
            freebox = new FreeboxClient(store, freeboxSsl(),
                    "https://mafreebox.freebox.fr", "http://mafreebox.freebox.fr");
        }
        return freebox;
    }

    /** TLS that trusts the Freebox root certificates (the Freebox does not use public ones). */
    private SSLSocketFactory freeboxSsl() {
        try (InputStream in = getResources().openRawResource(R.raw.freebox_ca)) {
            KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
            ks.load(null, null);
            int i = 0;
            for (Certificate c : CertificateFactory.getInstance("X.509").generateCertificates(in)) {
                ks.setCertificateEntry("freebox" + i++, c);
            }
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, tmf.getTrustManagers(), null);
            return ctx.getSocketFactory();
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private interface FreeboxJob {
        void run(JSONObject out) throws Exception;
    }

    /** Runs a Freebox operation in the background, then calls window.onFreebox(result) in the page. */
    private void freeboxAsync(String op, FreeboxJob job) {
        freeboxThread.execute(() -> {
            JSONObject out = new JSONObject();
            try {
                out.put("op", op);
                job.run(out);
                out.put("ok", true);
            } catch (FreeboxClient.FbxException e) {
                putQuietly(out, "error", e.code);
            } catch (InterruptedException e) {
                return;
            } catch (Exception e) {
                putQuietly(out, "error", "unreachable");
                putQuietly(out, "detail", e.toString());
            }
            pushFreebox(out);
        });
    }

    private void pushFreebox(JSONObject o) {
        runOnUiThread(() -> web.evaluateJavascript("window.onFreebox && window.onFreebox(" + o + ")", null));
    }

    private static void putQuietly(JSONObject o, String k, Object v) {
        try {
            o.put(k, v);
        } catch (org.json.JSONException ignored) {
            // cannot happen with these values
        }
    }

    // ---------------------------------------------------------------- permissions

    private void requestStartupPermissions() {
        List<String> missing = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (!hasCalendar()) missing.add(Manifest.permission.READ_CALENDAR);
        if (!hasBluetoothScan()) {
            missing.add(Build.VERSION.SDK_INT >= 31 ? Manifest.permission.BLUETOOTH_SCAN : Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (missing.isEmpty()) return;
        permissionRequestRunning = true;
        requestPermissions(missing.toArray(new String[0]), REQ_PERMISSIONS);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == REQ_BLUETOOTH) {
            web.evaluateJavascript("window.onNativeSensorPermission && window.onNativeSensorPermission("
                    + hasBluetoothScan() + ")", null);
            return;
        }
        if (code == REQ_CALENDAR) {
            web.evaluateJavascript("window.onNativeCalendarPermission && window.onNativeCalendarPermission("
                    + hasCalendar() + ")", null);
            return;
        }
        permissionRequestRunning = false;
        answerGeolocation();
        web.evaluateJavascript("window.onNativeCalendarPermission && window.onNativeCalendarPermission("
                + hasCalendar() + ")", null);
        web.evaluateJavascript("window.onNativeSensorPermission && window.onNativeSensorPermission("
                + hasBluetoothScan() + ")", null);
    }

    /** Bluetooth LE scan permission: "Nearby devices" on Android 12+, precise location before. */
    private boolean hasBluetoothScan() {
        String p = Build.VERSION.SDK_INT >= 31 ? Manifest.permission.BLUETOOTH_SCAN : Manifest.permission.ACCESS_FINE_LOCATION;
        return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasCalendar() {
        return checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasLocation() {
        return checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void answerGeolocation() {
        if (pendingGeo == null) return;
        pendingGeo.invoke(pendingGeoOrigin, hasLocation(), false);
        pendingGeo = null;
    }

    // ---------------------------------------------------------------- WebView plumbing

    private class AssetClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (!HOST.equals(url.getHost())) return null; // weather, radio...: normal network
            String path = url.getPath() == null ? "" : url.getPath().replaceFirst("^/", "");
            try {
                return new WebResourceResponse(mimeType(path), "UTF-8", getAssets().open(path));
            } catch (IOException e) {
                WebResourceResponse notFound = new WebResourceResponse("text/plain", "UTF-8", null);
                notFound.setStatusCodeAndReasonPhrase(404, "Not Found");
                return notFound;
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (HOST.equals(request.getUrl().getHost())) return false;
            startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); // external links: browser
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            recreate(); // the page crashed or was killed for memory: start again
            return true;
        }
    }

    private static String mimeType(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".js")) return "application/javascript";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".json") || path.endsWith(".webmanifest")) return "application/json";
        return "application/octet-stream";
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            if (hasLocation()) {
                callback.invoke(origin, true, false);
                return;
            }
            pendingGeo = callback;
            pendingGeoOrigin = origin;
            if (!permissionRequestRunning) {
                permissionRequestRunning = true;
                requestPermissions(new String[]{Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_PERMISSIONS);
            }
        }
    }

    /** Landscape only (both ways up) when locked, otherwise follows the phone. */
    private void applyOrientation() {
        setRequestedOrientation(App.landscapeLock(this)
                ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                : ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR);
    }

    // ---------------------------------------------------------------- bridge for the page

    private class Bridge {
        @JavascriptInterface
        public void keepScreenOn(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void requestBattery() {
            runOnUiThread(MainActivity.this::pushBattery);
        }

        @JavascriptInterface
        public void setNextAlarm(String epochMillis) {
            long at;
            try {
                at = Long.parseLong(epochMillis);
            } catch (NumberFormatException e) {
                return;
            }
            AlarmReceiver.schedule(MainActivity.this, at);
        }

        @JavascriptInterface
        public String consumePendingRing() {
            AlarmReceiver.cancelNotification(MainActivity.this); // the page takes over from here
            return Long.toString(App.takePendingRing(MainActivity.this));
        }

        /** Alarm ringing: make sure the media volume (used by the page) is audible. */
        @JavascriptInterface
        public void ringStarted() {
            runOnUiThread(() -> { ringing = true; scheduleCloseUnplugged(0, true); });
            AlarmReceiver.cancelNotification(MainActivity.this);
            AudioManager am = getSystemService(AudioManager.class);
            int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int current = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            int minimum = (int) Math.ceil(max * 0.4);
            if (current < minimum) {
                try {
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, minimum, 0);
                    volumeBeforeRing = current;
                } catch (SecurityException ignored) {
                    // Do Not Disturb may forbid it
                }
            }
        }

        @JavascriptInterface
        public void ringStopped() {
            runOnUiThread(() -> { ringing = false; scheduleCloseUnplugged(CLOSE_WHEN_IDLE_MS, true); });
            AlarmReceiver.cancelNotification(MainActivity.this);
            if (volumeBeforeRing < 0) return;
            try {
                getSystemService(AudioManager.class).setStreamVolume(AudioManager.STREAM_MUSIC, volumeBeforeRing, 0);
            } catch (SecurityException ignored) {
                // ignore
            }
            volumeBeforeRing = -1;
        }

        /** versionName of the installed APK (e.g. "1.7"), shown at the bottom of the settings. */
        @JavascriptInterface
        public String getVersion() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (PackageManager.NameNotFoundException e) {
                return "?";
            }
        }

        /** {paired, name, domain, remote}. */
        @JavascriptInterface
        public String freeboxInfo() {
            try {
                return freebox().info().toString();
            } catch (Exception e) {
                return "{\"paired\":false}";
            }
        }

        /** Asks the Freebox for access; the user accepts on the Freebox. Answers op "pair". */
        @JavascriptInterface
        public void freeboxPair() {
            freeboxAsync("pair", out -> {
                String version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
                JSONObject perms = freebox().pair("Horloge Météo", version, Build.MODEL, status -> {
                    JSONObject p = new JSONObject();
                    putQuietly(p, "op", "pair");
                    putQuietly(p, "pending", true);
                    pushFreebox(p);
                });
                out.put("explorer", perms.optBoolean("explorer", false));
            });
        }

        @JavascriptInterface
        public void freeboxForget() {
            freeboxThread.execute(() -> freebox().forget());
        }

        /** Writes the thermometer readings (JSON text) to the Freebox. Answers op "publish". */
        @JavascriptInterface
        public void freeboxPublish(String json) {
            freeboxAsync("publish", out -> freebox().publish(json));
        }

        /** Reads the readings written by another phone. Answers op "read" with "data". */
        @JavascriptInterface
        public void freeboxRead() {
            freeboxAsync("read", out -> out.put("data", freebox().read()));
        }

        @JavascriptInterface
        public boolean getCloseUnplugged() {
            return App.closeUnplugged(MainActivity.this);
        }

        @JavascriptInterface
        public void setCloseUnplugged(boolean on) {
            App.setCloseUnplugged(MainActivity.this, on);
            runOnUiThread(() -> scheduleCloseUnplugged(CLOSE_WHEN_IDLE_MS, true));
        }

        @JavascriptInterface
        public boolean getLandscapeLock() {
            return App.landscapeLock(MainActivity.this);
        }

        @JavascriptInterface
        public void setLandscapeLock(boolean on) {
            App.setLandscapeLock(MainActivity.this, on);
            runOnUiThread(MainActivity.this::applyOrientation);
        }

        @JavascriptInterface
        public boolean getAutoStart() {
            return App.autoStart(MainActivity.this);
        }

        @JavascriptInterface
        public void setAutoStart(boolean on) {
            App.setAutoStart(MainActivity.this, on);
            if (on) DockService.start(MainActivity.this);
            else DockService.stop(MainActivity.this);
        }

        @JavascriptInterface
        public boolean canDrawOverlays() {
            return Settings.canDrawOverlays(MainActivity.this);
        }

        @JavascriptInterface
        public void openOverlaySettings() {
            startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())));
        }

        /** Notifications allowed and, on Android 14+, full-screen notifications allowed. */
        @JavascriptInterface
        public boolean canRingWhenLocked() {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (!nm.areNotificationsEnabled()) return false;
            return Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent();
        }

        @JavascriptInterface
        public void openFullScreenSettings() {
            NotificationManager nm = getSystemService(NotificationManager.class);
            Intent i;
            if (nm.areNotificationsEnabled() && Build.VERSION.SDK_INT >= 34) {
                i = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getPackageName()));
            } else {
                i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
            }
            startActivity(i);
        }

        // ---- SwitchBot thermo-hygrometers (Bluetooth LE)

        @JavascriptInterface
        public boolean hasSensorPermission() {
            return hasBluetoothScan();
        }

        @JavascriptInterface
        public void requestSensorPermission() {
            String p = Build.VERSION.SDK_INT >= 31 ? Manifest.permission.BLUETOOTH_SCAN : Manifest.permission.ACCESS_FINE_LOCATION;
            runOnUiThread(() -> requestPermissions(new String[]{p}, REQ_BLUETOOTH));
        }

        @JavascriptInterface
        public boolean isBluetoothOn() {
            return sensors.isBluetoothOn(MainActivity.this);
        }

        /** Listens for `durationMs`, then calls window.onNativeSensors(result). */
        @JavascriptInterface
        public void scanSensors(int durationMs) {
            if (!hasBluetoothScan()) {
                runOnUiThread(() -> web.evaluateJavascript(
                        "window.onNativeSensors && window.onNativeSensors({\"error\":\"permission\"})", null));
                return;
            }
            long ms = Math.max(1000, Math.min(durationMs, 15000));
            runOnUiThread(() -> sensors.scan(MainActivity.this, ms, json ->
                    web.evaluateJavascript("window.onNativeSensors && window.onNativeSensors(" + json + ")", null)));
        }

        // ---- calendar (Google Agenda synced on the phone)

        @JavascriptInterface
        public boolean hasCalendarPermission() {
            return hasCalendar();
        }

        @JavascriptInterface
        public void requestCalendarPermission() {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.READ_CALENDAR}, REQ_CALENDAR));
        }

        @JavascriptInterface
        public String calendarInfo() {
            return hasCalendar() ? CalendarReader.info(MainActivity.this) : "{}";
        }

        /** Events between two epoch times (strings, as JS numbers), as a JSON array. */
        @JavascriptInterface
        public String getEvents(String from, String to) {
            if (!hasCalendar()) return "[]";
            try {
                return CalendarReader.events(MainActivity.this, Long.parseLong(from), Long.parseLong(to));
            } catch (NumberFormatException e) {
                return "[]";
            }
        }
    }
}
