package com.zephir.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * Keeps the chat page connected while Zephir is not on screen, so new messages
 * can ring. There is no push service: messages come straight from the server
 * and are decrypted on this phone, in memory.
 *
 * Notifications name the chat but never contain message text, because Android
 * can keep a notification history on disk.
 */
public class KeepAlive extends Service {
    static final String EXTRA_CONV = "conv";
    private static final String ACTION_QUIT = "com.zephir.app.QUIT";
    private static final String CH_LINK = "connection";
    // Android fixes a channel's sound when it is created: a new sound needs a new id.
    private static final String CH_MSG = "messages-2";
    private static final String CH_MSG_OLD = "messages";
    private static final int ID_LINK = 1;
    private static final int ID_MSG = 2; // one per chat, told apart by tag
    private static final int GREEN = Color.rgb(0, 255, 102);

    private ConnectivityManager.NetworkCallback netCallback;

    static boolean canNotify(Context c) {
        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        return manager(c).areNotificationsEnabled();
    }

    static boolean isWanted(Context c) {
        return MainActivity.prefs(c).getBoolean("background", false) && MainActivity.prefs(c).getString("server", null) != null;
    }

    /** Call only while the app is on screen, at boot, or from the service itself. */
    static void start(Context c) {
        MainActivity.prefs(c).edit().putBoolean("background", true).apply();
        try { c.startForegroundService(new Intent(c, KeepAlive.class)); } catch (IllegalStateException ignored) { /* not allowed right now */ }
    }

    private static NotificationManager manager(Context c) {
        return c.getSystemService(NotificationManager.class);
    }

    private static void createChannels(Context c) {
        NotificationChannel link = new NotificationChannel(CH_LINK, "Connection", NotificationManager.IMPORTANCE_LOW);
        link.setDescription("Shown while Zephir listens for messages");
        link.setShowBadge(false);
        NotificationChannel msg = new NotificationChannel(CH_MSG, "New messages", NotificationManager.IMPORTANCE_HIGH);
        msg.setDescription("Sound and vibration for new messages");
        // Our own sound: the phone's default may be set to "None".
        msg.setSound(Uri.parse("android.resource://" + c.getPackageName() + "/raw/message"),
                new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        msg.enableVibration(true);
        msg.enableLights(true);
        msg.setLightColor(GREEN);
        manager(c).deleteNotificationChannel(CH_MSG_OLD);
        manager(c).createNotificationChannel(link);
        manager(c).createNotificationChannel(msg);
    }

    private static PendingIntent open(Context c, String convId) {
        Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (convId != null) i.putExtra(EXTRA_CONV, convId);
        int code = convId == null ? 0 : convId.hashCode();
        return PendingIntent.getActivity(c, code, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void notifyMessage(Context c, String convId, String title) {
        if (!canNotify(c)) return;
        createChannels(c);
        Notification locked = new Notification.Builder(c, CH_MSG)
                .setSmallIcon(R.drawable.ic_stat).setColor(GREEN)
                .setContentTitle("Zephir").setContentText("New message").build();
        Notification n = new Notification.Builder(c, CH_MSG)
                .setSmallIcon(R.drawable.ic_stat).setColor(GREEN)
                .setContentTitle(title).setContentText("New message")
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(locked)
                .setAutoCancel(true).setContentIntent(open(c, convId)).build();
        manager(c).notify(convId, ID_MSG, n);
    }

    static void clearMessage(Context c, String convId) {
        manager(c).cancel(convId, ID_MSG);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_QUIT.equals(intent.getAction())) {
            MainActivity.prefs(this).edit().putBoolean("background", false).apply();
            manager(this).cancelAll();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            MainActivity.quit();
            return START_NOT_STICKY;
        }
        createChannels(this);
        PendingIntent quit = PendingIntent.getService(this, 0,
                new Intent(this, KeepAlive.class).setAction(ACTION_QUIT), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, CH_LINK)
                .setSmallIcon(R.drawable.ic_stat).setColor(GREEN)
                .setContentTitle("Zephir is listening for messages")
                .setOngoing(true).setShowWhen(false)
                .setContentIntent(open(this, null))
                .addAction(new Notification.Action.Builder(null, "Quit", quit).build())
                .build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID_LINK, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        else startForeground(ID_LINK, n);

        if (!isWanted(this)) { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(); return START_NOT_STICKY; }
        MainActivity.ensurePage(this); // after a reboot, or if Android restarted us
        watchNetwork();
        return START_STICKY;
    }

    /** Reconnect at once when the phone changes network, even with the screen off. */
    private void watchNetwork() {
        if (netCallback != null) return;
        PowerManager.WakeLock wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "zephir:reconnect");
        wake.setReferenceCounted(false);
        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                wake.acquire(15_000);
                MainActivity.runJs("window.zephirReconnect&&zephirReconnect()");
            }
        };
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(netCallback, new Handler(Looper.getMainLooper()));
    }

    @Override
    public void onDestroy() {
        if (netCallback != null) getSystemService(ConnectivityManager.class).unregisterNetworkCallback(netCallback);
        netCallback = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
