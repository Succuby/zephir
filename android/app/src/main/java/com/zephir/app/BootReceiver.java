package com.zephir.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Start listening again after a reboot or an app update, unless the user chose Quit. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        String a = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(a) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) return;
        if (KeepAlive.isWanted(c) && KeepAlive.canNotify(c)) KeepAlive.start(c);
    }
}
