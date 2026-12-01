package com.hostcaster.app.remote;

import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.Map;

/**
 * HostCasterRemote: Your devices on Android. Songs of the person's other devices play from
 * /_hostcaster_remote_/&lt;token&gt;/&lt;deviceId&gt;/&lt;songId&gt; on the app's own origin (DeviceMusicStream hands those
 * requests to {@link #serve}); the page answers each one ({@link RemoteStream}). The token is new on every start.
 * <ul>
 *   <li>status() -&gt; { base: '/_hostcaster_remote_/&lt;token&gt;/' }; deviceName() -&gt; { name } ("OnePlus LE2125")</li>
 *   <li>events: request {req, song, start, end?}, consumed {req, bytes}, cancel {req}</li>
 *   <li>head({req, total, start, end, mime}), chunk({req, data: base64}), end({req}), fail({req, code, message})</li>
 * </ul>
 * The calls never block the plugin thread: chunks wait in the request's queue for its writer thread.
 */
@CapacitorPlugin(name = "HostCasterRemote")
public class RemotePlugin extends Plugin {

    static final String TOKEN = newToken();
    private static volatile RemotePlugin current;
    private RemoteStream stream;

    private static String newToken() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }

    /** An OS pipe: the WebView reads one end; closing it makes the writer's next write fail (the WebView let go). */
    private static RemoteStream.Pipe osPipe() throws IOException {
        ParcelFileDescriptor[] fds = ParcelFileDescriptor.createPipe();
        InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(fds[0]);
        OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(fds[1]);
        return new RemoteStream.Pipe() {
            @Override
            public InputStream source() {
                return in;
            }

            @Override
            public OutputStream sink() {
                return out;
            }
        };
    }

    @Override
    public void load() {
        stream = new RemoteStream(
            TOKEN,
            new RemoteStream.Events() {
                @Override
                public void request(String req, String song, long start, Long end) {
                    JSObject e = new JSObject();
                    e.put("req", req);
                    e.put("song", song);
                    e.put("start", start);
                    if (end != null) e.put("end", end.longValue());
                    notifyListeners("request", e);
                }

                @Override
                public void consumed(String req, long bytes) {
                    JSObject e = new JSObject();
                    e.put("req", req);
                    e.put("bytes", bytes);
                    notifyListeners("consumed", e);
                }

                @Override
                public void cancel(String req) {
                    JSObject e = new JSObject();
                    e.put("req", req);
                    notifyListeners("cancel", e);
                }
            },
            RemotePlugin::osPipe,
            RemoteStream.HEAD_TIMEOUT_MS
        );
        current = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (stream != null) stream.closeAll();
        if (current == this) current = null;
    }

    /**
     * DeviceMusicStream: the WebView starts loading a page (a reload, a crash recovery). The old page's song requests
     * have nobody to answer them any more: they all end now (the IO threads waiting for a head, the writers).
     */
    public static void pageStarted() {
        RemotePlugin p = current;
        if (p != null && p.stream != null) p.stream.closeAll();
    }

    /** DeviceMusicStream, on the WebView's IO thread: /_hostcaster_remote_/&lt;rest&gt; (blocks up to 30 s for the head). */
    public static WebResourceResponse serve(WebResourceRequest request, String rest) {
        RemotePlugin p = current;
        RemoteStream.Answer a = p == null || p.stream == null
            ? RemoteStream.text(503, "Service Unavailable")
            : p.stream.serve(rest, request.getMethod(), header(request, "Range"), p.hasListeners("request"));
        // the WebView takes a bare type here (parameters such as codecs are not needed to play)
        String mime = a.mime.split(";")[0].trim();
        return new WebResourceResponse(mime, mime.startsWith("text/") ? "utf-8" : null, a.status, a.reason, a.headers, a.body);
    }

    private static String header(WebResourceRequest r, String name) {
        Map<String, String> h = r.getRequestHeaders();
        if (h == null) return null;
        for (Map.Entry<String, String> e : h.entrySet()) if (name.equalsIgnoreCase(e.getKey())) return e.getValue();
        return null;
    }

    /** A whole number from the call (JS numbers arrive as Integer, Long or Double). */
    private static Long whole(PluginCall call, String key) {
        Object v = call.getData().opt(key);
        if (v instanceof Integer || v instanceof Long) return ((Number) v).longValue();
        if (v instanceof Double) {
            double d = (Double) v;
            if (d == Math.rint(d) && Math.abs(d) <= 9007199254740991d) return (long) d;
        }
        if (v instanceof String) {
            try {
                return Long.parseLong((String) v);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    private static JSObject ok(boolean ok) {
        JSObject r = new JSObject();
        r.put("ok", ok);
        return r;
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("base", RemoteStream.PREFIX + TOKEN + "/");
        call.resolve(r);
    }

    /** "OnePlus LE2125": the maker and model (the person can rename it in Your devices) */
    @PluginMethod
    public void deviceName(PluginCall call) {
        JSObject r = new JSObject();
        r.put("name", deviceName(Build.MANUFACTURER, Build.MODEL));
        call.resolve(r);
    }

    static String deviceName(String manufacturer, String model) {
        String maker = manufacturer == null ? "" : manufacturer.trim();
        String m = model == null ? "" : model.trim();
        if (!maker.isEmpty()) maker = maker.substring(0, 1).toUpperCase(Locale.ROOT) + maker.substring(1);
        // some models already start with the maker ("Pixel 8" does not, "SM-S918B" does not, "OnePlus Nord" does)
        String name = !maker.isEmpty() && m.toLowerCase(Locale.ROOT).startsWith(maker.toLowerCase(Locale.ROOT)) ? m : (maker + " " + m).trim();
        if (name.isEmpty()) name = "Android phone";
        return name.length() > 60 ? name.substring(0, 60).trim() : name;
    }

    @PluginMethod
    public void head(PluginCall call) {
        Long total = whole(call, "total");
        Long start = whole(call, "start");
        Long end = whole(call, "end");
        String req = call.getString("req");
        boolean done = total != null && start != null && end != null && stream.head(req, total, start, end, call.getString("mime", ""));
        if (!done && (total == null || start == null || end == null)) stream.fail(req, "protocol", "Bad head");
        call.resolve(ok(done));
    }

    @PluginMethod
    public void chunk(PluginCall call) {
        String req = call.getString("req");
        String data = call.getString("data");
        byte[] bytes;
        try {
            bytes = data == null ? null : Base64.decode(data, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            bytes = null;
        }
        if (bytes == null) {
            stream.fail(req, "protocol", "Not base64");
            call.resolve(ok(false));
            return;
        }
        call.resolve(ok(stream.chunk(req, bytes)));
    }

    @PluginMethod
    public void end(PluginCall call) {
        call.resolve(ok(stream.end(call.getString("req"))));
    }

    @PluginMethod
    public void fail(PluginCall call) {
        call.resolve(ok(stream.fail(call.getString("req"), call.getString("code", "read_failed"), call.getString("message", ""))));
    }
}
