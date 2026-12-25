package com.hostcaster.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * HostCasterSaveFile: writes a file the person asked for (a backup, a playlist, the recovery key) where they choose in
 * Android's own save screen. An Android WebView ignores a download of a blob: address without any error, so the page
 * cannot save by itself. The bytes come in pieces (a backup with songs can be large) and finish() answers with the
 * number of bytes written, which the page compares with the file. No storage permission: only the chosen document.
 */
@CapacitorPlugin(name = "HostCasterSaveFile")
public class SaveFilePlugin extends Plugin {

    private static final class Target {
        final String id = UUID.randomUUID().toString();
        final Uri uri;
        final OutputStream out;
        long bytes;

        Target(Uri uri, OutputStream out) {
            this.uri = uri;
            this.out = out;
        }
    }

    // one thread: pieces are written in the order they arrive, never on the UI thread
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Target active; // only touched on `io`

    @PluginMethod
    public void create(PluginCall call) {
        String name = call.getString("name", "");
        String mime = call.getString("mime", "application/octet-stream");
        if (name.isEmpty() || name.length() > 200 || name.contains("/")) {
            call.reject("Invalid file name");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(call, intent, "created");
        } catch (RuntimeException e) {
            call.reject("This device has no screen to save files", e);
        }
    }

    @ActivityCallback
    private void created(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        Uri uri = data != null ? data.getData() : null;
        if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        io.execute(() -> {
            discard();
            try {
                // "wt": choosing an existing file replaces it, with nothing of a longer old file left at the end
                OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt");
                if (out == null) throw new IOException("no stream");
                active = new Target(uri, out);
                call.resolve(new JSObject().put("id", active.id));
            } catch (IOException | RuntimeException e) {
                call.reject("Could not write to that place", e instanceof Exception ? (Exception) e : null);
            }
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String id = call.getString("id", "");
        String data = call.getString("data", "");
        io.execute(() -> {
            if (active == null || !active.id.equals(id)) {
                call.reject("That file is not open");
                return;
            }
            try {
                byte[] piece = Base64.decode(data, Base64.NO_WRAP);
                active.out.write(piece);
                active.bytes += piece.length;
                call.resolve();
            } catch (IOException | RuntimeException e) {
                discard();
                call.reject("Could not write the file", (Exception) e);
            }
        });
    }

    @PluginMethod
    public void finish(PluginCall call) {
        String id = call.getString("id", "");
        io.execute(() -> {
            if (active == null || !active.id.equals(id)) {
                call.reject("That file is not open");
                return;
            }
            try {
                active.out.flush();
                active.out.close();
                long bytes = active.bytes;
                active = null;
                call.resolve(new JSObject().put("bytes", bytes));
            } catch (IOException | RuntimeException e) {
                discard();
                call.reject("Could not finish the file", (Exception) e);
            }
        });
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String id = call.getString("id", "");
        io.execute(() -> {
            if (active != null && active.id.equals(id)) discard();
            call.resolve();
        });
    }

    /** Never leaves half a file that looks like a good one. */
    private void discard() {
        Target t = active;
        active = null;
        if (t == null) return;
        try {
            t.out.close();
        } catch (IOException | RuntimeException ignored) {
            // it is deleted next
        }
        try {
            DocumentsContract.deleteDocument(getContext().getContentResolver(), t.uri);
        } catch (Exception ignored) {
            // some places do not allow deleting: the page still says it was not saved
        }
    }

    @Override
    protected void handleOnDestroy() {
        io.execute(this::discard);
        io.shutdown();
    }
}
