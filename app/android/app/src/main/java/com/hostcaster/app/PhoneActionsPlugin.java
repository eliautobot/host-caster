package com.hostcaster.app;

import android.app.KeyguardManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.AlarmClock;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.text.DateFormat;
import java.util.Calendar;
import java.util.Locale;

/**
 * Only the foreground user can authorize one handoff. Keep the native intent
 * here rather than letting the caller substitute a different action after review.
 * All state (including pause, expiry, cancellation and launch) is on the UI thread.
 */
@CapacitorPlugin(name = "HostCasterPhone")
public final class PhoneActionsPlugin extends Plugin {
    private final Handler main = new Handler(Looper.getMainLooper());
    private static final long REVIEW_MS = 30_000;
    private static final long DISPATCH_MS = 5_000;
    private Request active;

    static final class Request {
        final String id;
        final String message;
        final Intent intent;
        final long alarmAt;
        AlertDialog dialog;
        PluginCall waiting;
        long deadline;
        boolean approved;

        Request(String id, String message, Intent intent, long alarmAt) {
            this.id = id;
            this.message = message;
            this.intent = intent;
            this.alarmAt = alarmAt;
        }

        boolean alarmIsCurrent() {
            if (alarmAt == 0) return true;
            // Android's clock intent carries only HH:mm. Never silently switch
            // days if the user waited past the time or changed time zones.
            int hour = intent.getIntExtra(AlarmClock.EXTRA_HOUR, -1);
            int minute = intent.getIntExtra(AlarmClock.EXTRA_MINUTES, -1);
            Calendar next = Calendar.getInstance();
            long now = next.getTimeInMillis();
            next.set(Calendar.HOUR_OF_DAY, hour);
            next.set(Calendar.MINUTE, minute);
            next.set(Calendar.SECOND, 0);
            next.set(Calendar.MILLISECOND, 0);
            if (next.getTimeInMillis() <= now) next.add(Calendar.DAY_OF_MONTH, 1);
            return next.getTimeInMillis() == alarmAt;
        }
    }

    /** Android app identifiers and protocols, never inferred from text or supplied by the model. */
    static Request parse(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches("[a-zA-Z0-9_-]{16,64}")) return null;
        switch (call.getString("kind", "")) {
            case "alarm": {
                Long at = call.getLong("at");
                if (at == null || at <= System.currentTimeMillis()) return null;
                Calendar time = Calendar.getInstance();
                time.setTimeInMillis(at);
                Intent intent = new Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, time.get(Calendar.HOUR_OF_DAY))
                    .putExtra(AlarmClock.EXTRA_MINUTES, time.get(Calendar.MINUTE))
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, false);
                String when = DateFormat.getDateTimeInstance(DateFormat.FULL, DateFormat.SHORT).format(time.getTime());
                return new Request(id, "Ask your clock app for an alarm on " + when + "?", intent, at);
            }
            case "timer": {
                Integer seconds = call.getInt("seconds");
                if (seconds == null || seconds < 1 || seconds > 86400) return null;
                String label = String.format(Locale.getDefault(), "%d h %02d min %02d s", seconds / 3600, seconds / 60 % 60, seconds % 60);
                Intent intent = new Intent(AlarmClock.ACTION_SET_TIMER)
                    .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, false);
                return new Request(id, "Ask your clock app to start a timer for " + label + "?", intent, 0);
            }
            case "navigate": {
                String app = call.getString("app", "");
                String place = call.getString("destination", "").trim();
                if (place.isEmpty() || place.length() > 240 || place.matches("(?s).*[\\p{Cc}\\p{Cf}].*")
                    || place.contains("://") || place.contains("@")) return null;
                Intent intent = new Intent(Intent.ACTION_VIEW);
                String name;
                if (app.equals("maps")) {
                    name = "Google Maps";
                    intent.setPackage("com.google.android.apps.maps");
                    intent.setData(Uri.parse("google.navigation:q=" + Uri.encode(place)));
                } else if (app.equals("waze")) {
                    name = "Waze";
                    intent.setPackage("com.waze");
                    boolean favorite = "home".equalsIgnoreCase(place) || "work".equalsIgnoreCase(place);
                    intent.setData(Uri.parse("https://waze.com/ul").buildUpon()
                        .appendQueryParameter(favorite ? "favorite" : "q", favorite ? place.toLowerCase(Locale.ROOT) : place)
                        .appendQueryParameter("navigate", "yes").build());
                } else return null;
                String source = Boolean.TRUE.equals(call.getBoolean("calendar")) ? " calendar" : "";
                return new Request(id, "Send this" + source + " destination to " + name + " for directions?\n\n" + place, intent, 0);
            }
            default: return null;
        }
    }

    private boolean foreground() {
        AppCompatActivity a = getActivity();
        if (a == null || a.isFinishing() || a.isDestroyed() ||
            !a.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) return false;
        KeyguardManager keyguard = a.getSystemService(KeyguardManager.class);
        return keyguard != null && !keyguard.isKeyguardLocked();
    }

    private static void result(PluginCall call, String status) {
        JSObject obj = new JSObject();
        obj.put("status", status);
        call.resolve(obj);
    }

    private void clear(String status) {
        Request r = active;
        active = null;
        if (r == null) return;
        main.removeCallbacksAndMessages(r);
        if (r.dialog != null) r.dialog.dismiss();
        if (r.waiting != null) result(r.waiting, status);
    }

    private void expire(Request r, long ttl) {
        main.removeCallbacksAndMessages(r);
        r.deadline = SystemClock.elapsedRealtime() + ttl;
        main.postAtTime(() -> {
            if (active == r) clear("expired");
        }, r, SystemClock.uptimeMillis() + ttl);
    }

    @PluginMethod
    public void review(PluginCall call) {
        main.post(() -> {
            if (!foreground()) { result(call, "foreground"); return; }
            if (active != null) { result(call, "busy"); return; }
            Request r = parse(call);
            if (r == null || !r.alarmIsCurrent()) { result(call, "invalid"); return; }
            active = r;
            r.waiting = call;
            expire(r, REVIEW_MS);
            try {
                r.dialog = new AlertDialog.Builder(getActivity())
                    .setTitle("Confirm phone request")
                    .setMessage(r.message)
                    .setNegativeButton(android.R.string.cancel, (d, w) -> { if (active == r) clear("cancelled"); })
                    .setOnCancelListener(d -> { if (active == r) clear("cancelled"); })
                    .setPositiveButton("Send request", (d, w) -> {
                        if (active != r || r.approved) return;
                        if (!foreground() || SystemClock.elapsedRealtime() >= r.deadline) { clear("expired"); return; }
                        r.approved = true;
                        r.waiting = null;
                        expire(r, DISPATCH_MS);
                        result(call, "approved");
                    }).show();
                r.dialog.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
            } catch (RuntimeException e) {
                clear("blocked");
            }
        });
    }

    @PluginMethod
    public void launch(PluginCall call) {
        main.post(() -> {
            Request r = active;
            if (r == null || !r.approved || !r.id.equals(call.getString("id"))) { result(call, "expired"); return; }
            clear("cancelled"); // consume first, even when launch fails
            if (!foreground()) { result(call, "foreground"); return; }
            if (SystemClock.elapsedRealtime() >= r.deadline || !r.alarmIsCurrent()) { result(call, "expired"); return; }
            try {
                getActivity().startActivity(r.intent);
                result(call, "sent"); // no result contract from these apps
            } catch (ActivityNotFoundException e) {
                result(call, "unavailable");
            } catch (RuntimeException e) {
                result(call, "blocked");
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        main.post(() -> {
            if (active != null && active.id.equals(call.getString("id"))) clear("cancelled");
            call.resolve();
        });
    }

    @Override
    protected void handleOnPause() { clear("cancelled"); }

    @Override
    protected void handleOnDestroy() { clear("cancelled"); }
}
