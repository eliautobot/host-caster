package com.hostcaster.app.remote;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * Your devices on Android: a song on another of the person's devices plays from
 * /_hostcaster_remote_/&lt;token&gt;/&lt;deviceId&gt;/&lt;songId&gt; on the app's own origin, with byte ranges for seeking.
 * The WebView asks on its IO thread ({@link #serve}); this tells the page (event {@code request} {req, song, start,
 * end}), blocks that thread up to 30 s for the page's head ({@link #head}: total, range, type), then answers 206 (200
 * without a Range) with a body that is a pipe: the page's chunks ({@link #chunk}, from the plugin thread, never
 * blocking it) go into a bounded queue that a writer thread of the request writes into the pipe. Every 256 KB written
 * (and when the queue runs dry) the page hears {@code consumed} {req, bytes} and grants the serving device more credit;
 * when the WebView closes the stream before the end (seek, next song) it hears {@code cancel} {req}. {@link #end},
 * {@link #fail}, a timeout and {@link #closeAll} end a request; every request leaves the table and its writer thread
 * ends. The body holds to the head's length: more bytes than it said break it, and it ends by itself at the last one.
 * A watchdog cancels a request whose writer waits on a reader that took nothing for {@link #STALL_MS} (the WebView
 * dropped a late answer without closing it): the page hears cancel and the other device stops sending. The page
 * starting to load again (DeviceMusicStream) calls {@link #closeAll}. Plain Java (unit tested on the JVM):
 * {@link RemotePlugin} connects it to Capacitor and the WebView.
 */
public final class RemoteStream {

    public static final String PREFIX = "/_hostcaster_remote_/";
    /** the last word for a page that stopped answering: the page's own limits (8 s link check, 20 s file limit on the
     * serving device, 25 s slow_read) and the player's (20 s for a song that shows nothing) come first */
    public static final long HEAD_TIMEOUT_MS = 30_000;
    /** consumption is reported every this many bytes written (and when the page's chunks run out) */
    public static final long CONSUMED_STEP = 256 * 1024;
    /** bytes waiting for a request's writer; the page's credit window keeps it well below (more = a broken page) */
    static final long MAX_QUEUED = 16L * 1024 * 1024;
    /** how long the writer waits for chunks before it reports what it wrote so far */
    static final long DRY_REPORT_MS = 50;
    /** bytes wait for the WebView and it took none for this long: the request is cancelled (a paused element reads
     * again by then, or asks anew with a Range when it was let go) */
    public static final long STALL_MS = 120_000;

    private static final Pattern ID = Pattern.compile("[A-Za-z0-9._~-]{1,128}");
    private static final byte[] END = new byte[0];
    private static final byte[] FAIL = new byte[0];
    private static final byte[] STOP = new byte[0];

    /** What the page hears (RemotePlugin turns these into plugin events). */
    public interface Events {
        void request(String req, String song, long start, Long end);

        void consumed(String req, long bytes);

        void cancel(String req);
    }

    /** One byte pipe: the WebView reads {@code source}, the request's writer thread writes {@code sink}. */
    public interface Pipe {
        InputStream source();

        OutputStream sink();
    }

    public interface PipeFactory {
        Pipe open() throws IOException;
    }

    /** An answer for the WebView (RemotePlugin makes a WebResourceResponse of it). */
    public static final class Answer {

        public final int status;
        public final String reason;
        public final String mime;
        public final Map<String, String> headers;
        public final InputStream body;

        Answer(int status, String reason, String mime, Map<String, String> headers, InputStream body) {
            this.status = status;
            this.reason = reason;
            this.mime = mime;
            this.headers = headers;
            this.body = body;
        }
    }

    /** A checked head: what the response says. */
    static final class Head {

        final long total;
        final long start;
        final long end;
        final String mime;

        Head(long total, long start, long end, String mime) {
            this.total = total;
            this.start = start;
            this.end = end;
            this.mime = mime;
        }

        long length() {
            return total == 0 ? 0 : end - start + 1;
        }
    }

    private enum State {
        WAITING,
        STREAMING,
        FAILED,
        DONE,
    }

    private final class Request {

        final String id;
        final String song;
        /** {start, end} asked (end -1 = to the end); null = the whole file */
        final long[] asked;
        final LinkedBlockingQueue<byte[]> queue = new LinkedBlockingQueue<>();
        final AtomicLong queued = new AtomicLong();
        final AtomicBoolean cancelSent = new AtomicBoolean();
        State state = State.WAITING;
        Head head;
        String failCode;
        String failMessage;
        /** the page failed after the head: the body ends with an error, not a short success */
        volatile boolean broken;
        volatile boolean readerGone;
        volatile boolean ended;
        volatile long expected;
        /** bytes the page delivered (never more than the head said) */
        final AtomicLong delivered = new AtomicLong();
        /** the pipe's end the WebView reads (closed by the watchdog and closeAll, which unblocks the writer) */
        volatile InputStream source;
        /** System.nanoTime() of the WebView's last read (0: none yet) */
        volatile long readAt;
        /** System.nanoTime() since the writer is in a write the reader has to make room for (0: not writing) */
        volatile long writeSince;

        Request(String id, String song, long[] asked) {
            this.id = id;
            this.song = song;
            this.asked = asked;
        }

        /** The WebView let go before the end: the page hears cancel (once) and the writer stops. */
        void cancel() {
            readerGone = true;
            open.remove(id, this);
            queue.offer(STOP);
            if (!ended && !broken && cancelSent.compareAndSet(false, true)) events.cancel(id);
        }

        /** closes the WebView's end of the pipe: a writer blocked on it gets an IOException and ends */
        void dropSource() {
            InputStream in = source;
            if (in == null) return;
            try {
                in.close();
            } catch (IOException ignored) {
                // closed already
            }
        }
    }

    private final String token;
    private final Events events;
    private final PipeFactory pipes;
    private final long headTimeoutMs;
    private final ConcurrentHashMap<String, Request> open = new ConcurrentHashMap<>();
    private final AtomicLong seq = new AtomicLong();
    private final AtomicInteger writers = new AtomicInteger();
    private final long stallMs;
    private final AtomicBoolean watching = new AtomicBoolean();
    /** the watchdog sleeps on it; the last writer to end wakes it so it ends at once */
    private final Object watchLock = new Object();

    public RemoteStream(String token, Events events, PipeFactory pipes, long headTimeoutMs) {
        this(token, events, pipes, headTimeoutMs, STALL_MS);
    }

    public RemoteStream(String token, Events events, PipeFactory pipes, long headTimeoutMs, long stallMs) {
        this.token = token;
        this.events = events;
        this.pipes = pipes;
        this.headTimeoutMs = headTimeoutMs;
        this.stallMs = stallMs;
    }

    /** '/_hostcaster_remote_/&lt;token&gt;/' (the page builds its song URLs on it) */
    public String base() {
        return PREFIX + token + "/";
    }

    /** open requests (tests, logs) */
    public int size() {
        return open.size();
    }

    /** writer threads still running (tests: none after everything ended) */
    public int liveWriters() {
        return writers.get();
    }

    // ---------------------------------------------------------------------------------------------- the WebView side

    /**
     * Answers /_hostcaster_remote_/&lt;rest&gt; on the WebView's IO thread (blocks up to the head timeout).
     * {@code listening} = the page subscribed to requests.
     */
    public Answer serve(String rest, String method, String rangeHeader, boolean listening) {
        String[] parts = rest == null ? new String[0] : rest.split("/", -1);
        if (parts.length != 3 || !token.equals(parts[0])) return text(403, "Forbidden");
        if (!validId(parts[1]) || !validId(parts[2])) return text(404, "Not Found");
        boolean headOnly = "HEAD".equalsIgnoreCase(method);
        if (!headOnly && method != null && !"GET".equalsIgnoreCase(method)) return text(405, "Method Not Allowed");
        if (!listening) return text(503, "Service Unavailable");
        long[] asked = parseRange(rangeHeader);
        Request r = new Request("a" + seq.incrementAndGet(), parts[1] + "/" + parts[2], asked);
        open.put(r.id, r);
        events.request(r.id, r.song, asked != null ? asked[0] : 0, asked != null && asked[1] >= 0 ? Long.valueOf(asked[1]) : null);

        Head head;
        synchronized (r) {
            long until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(headTimeoutMs);
            while (r.state == State.WAITING) {
                long left = until - System.nanoTime();
                if (left <= 0) break;
                try {
                    TimeUnit.NANOSECONDS.timedWait(r, left);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            if (r.state == State.WAITING) {
                r.state = State.DONE;
                open.remove(r.id, r);
                if (r.cancelSent.compareAndSet(false, true)) events.cancel(r.id);
                return text(504, "Gateway Timeout");
            }
            if (r.state != State.STREAMING) {
                open.remove(r.id, r);
                r.state = State.DONE;
                return text(failStatus(r.failCode), r.failMessage != null && !r.failMessage.isEmpty() ? r.failMessage : "Failed");
            }
            head = r.head;
            r.expected = head.length();
        }

        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Accept-Ranges", "bytes");
        headers.put("Content-Length", String.valueOf(head.length()));
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
        if (asked != null) headers.put("Content-Range", "bytes " + head.start + "-" + head.end + "/" + head.total);
        int status = asked != null ? 206 : 200;
        String reason = asked != null ? "Partial Content" : "OK";
        if (headOnly || head.length() == 0) {
            // no bytes to send: the page drops the request
            synchronized (r) {
                r.state = State.DONE;
            }
            open.remove(r.id, r);
            if (head.length() > 0 && r.cancelSent.compareAndSet(false, true)) events.cancel(r.id);
            return new Answer(status, reason, head.mime, headers, new ByteArrayInputStream(new byte[0]));
        }
        Pipe pipe;
        try {
            pipe = pipes.open();
        } catch (IOException e) {
            open.remove(r.id, r);
            if (r.cancelSent.compareAndSet(false, true)) events.cancel(r.id);
            return text(500, "Internal Server Error");
        }
        r.source = pipe.source();
        writers.incrementAndGet();
        Thread writer = new Thread(() -> write(r, pipe.sink()), "hc-remote-" + r.id);
        writer.setDaemon(true);
        writer.start();
        watch();
        return new Answer(status, reason, head.mime, headers, new Body(pipe.source(), r, asked != null ? head.start : 0, head.total));
    }

    /** The request's writer thread: queue -> pipe, consumed every 256 KB (and when the chunks run dry). */
    private void write(Request r, OutputStream sink) {
        long written = 0;
        long reported = 0;
        try {
            while (true) {
                byte[] b = r.queue.poll(written > reported ? DRY_REPORT_MS : 1000, TimeUnit.MILLISECONDS);
                if (b == null) {
                    if (r.readerGone) break;
                    if (written > reported) {
                        events.consumed(r.id, written - reported);
                        reported = written;
                    }
                    continue;
                }
                if (b == END || b == FAIL || b == STOP) break;
                r.queued.addAndGet(-b.length);
                r.writeSince = System.nanoTime();
                try {
                    sink.write(b);
                } finally {
                    r.writeSince = 0;
                }
                written += b.length;
                // the last byte the head announced: the body is complete (a later end changes nothing)
                if (r.expected > 0 && written >= r.expected) break;
                if (written - reported >= CONSUMED_STEP) {
                    events.consumed(r.id, written - reported);
                    reported = written;
                }
            }
            sink.flush();
        } catch (IOException e) {
            // the WebView closed its end of the pipe: it let go
            r.cancel();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            try {
                sink.close();
            } catch (IOException ignored) {
                // closing
            }
            open.remove(r.id, r);
            synchronized (r) {
                r.state = State.DONE;
            }
            r.queue.clear();
            if (writers.decrementAndGet() == 0) {
                synchronized (watchLock) {
                    watchLock.notifyAll();
                }
            }
        }
    }

    /** What the WebView reads: the pipe, ending with an error when the page failed or the bytes came up short. */
    private static final class Body extends InputStream {

        private final InputStream in;
        private final Request r;
        /** where the bytes start in the file, and the file's size (for the WebView's own range step, see skip) */
        private final long start;
        private final long total;
        private long skipped;
        private long read;
        private boolean closed;

        Body(InputStream in, Request r, long start, long total) {
            this.in = in;
            this.r = r;
            this.start = start;
            this.total = total;
        }

        /**
         * The WebView applies the request's Range to an answer itself: it asks how many bytes the stream has, then skips
         * to the range's first byte before reading, even when the answer is a 206 that already starts there. Those first
         * `start` bytes are not in this stream, so skipping over them only moves a position (the default skip would read
         * and throw away the song itself: every range not starting at 0, so every seek, failed).
         */
        @Override
        public long skip(long n) throws IOException {
            if (n <= 0) return 0;
            if (read == 0 && skipped < start) {
                long k = Math.min(n, start - skipped);
                skipped += k;
                return k;
            }
            return super.skip(n);
        }

        private int counted(int n) throws IOException {
            if (n < 0) {
                if (r.broken || read < r.expected) throw new IOException("The song stopped coming");
                return -1;
            }
            read += n;
            if (n > 0) r.readAt = System.nanoTime();
            return n;
        }

        @Override
        public int read() throws IOException {
            int b = in.read();
            if (b < 0) return counted(-1);
            counted(1);
            return b;
        }

        @Override
        public int read(byte[] buf, int off, int len) throws IOException {
            return counted(in.read(buf, off, len));
        }

        /** Before the first byte: what is left of the whole file from the position (the WebView checks the range on it). */
        @Override
        public int available() throws IOException {
            if (read == 0 && start > 0) return (int) Math.max(0, Math.min(Integer.MAX_VALUE, total - skipped));
            return in.available();
        }

        @Override
        public void close() throws IOException {
            if (closed) return;
            closed = true;
            try {
                in.close();
            } finally {
                if (read < r.expected) r.cancel();
                else r.readerGone = true;
            }
        }
    }

    // ---------------------------------------------------------------------------------------------- the page side

    /** The page's head for a waiting request. False when the request is not waiting (gone, or a protocol error). */
    public boolean head(String req, long total, long start, long end, String mime) {
        Request r = req == null ? null : open.get(req);
        if (r == null) return false;
        synchronized (r) {
            if (r.state != State.WAITING) {
                protocolError(r, "a second head");
                return false;
            }
            Head h = checkHead(total, start, end, mime, r.asked);
            if (h == null) {
                r.state = State.FAILED;
                r.failCode = "bad_head";
                r.failMessage = "Bad Gateway";
                r.notifyAll();
                if (r.cancelSent.compareAndSet(false, true)) events.cancel(r.id);
                return false;
            }
            r.head = h;
            r.expected = h.length();
            r.state = State.STREAMING;
            r.notifyAll();
        }
        return true;
    }

    /** Bytes for a request after its head; never blocks (they wait in the request's queue for its writer). */
    public boolean chunk(String req, byte[] bytes) {
        Request r = req == null ? null : open.get(req);
        if (r == null || bytes == null) return false;
        if (r.ended || r.broken) return false;
        synchronized (r) {
            if (r.state == State.WAITING) {
                protocolError(r, "bytes before the head");
                return false;
            }
        }
        if (bytes.length == 0) return true;
        if (r.delivered.addAndGet(bytes.length) > r.expected) {
            protocolError(r, "more bytes than the head said");
            return false;
        }
        if (r.queued.addAndGet(bytes.length) > MAX_QUEUED) {
            protocolError(r, "more bytes than its credit");
            return false;
        }
        return r.queue.offer(bytes);
    }

    /** All bytes sent: the writer finishes the pipe (a short body ends as an error for the WebView). */
    public boolean end(String req) {
        Request r = req == null ? null : open.get(req);
        if (r == null) return false;
        synchronized (r) {
            if (r.state == State.WAITING) {
                r.state = State.FAILED;
                r.failCode = "ended";
                r.failMessage = "Bad Gateway";
                r.notifyAll();
                return true;
            }
        }
        r.ended = true;
        r.queue.offer(END);
        return true;
    }

    /** The page could not get the song: before the head an error status, after it a broken body. */
    public boolean fail(String req, String code, String message) {
        Request r = req == null ? null : open.get(req);
        if (r == null) return false;
        synchronized (r) {
            if (r.state == State.WAITING) {
                r.state = State.FAILED;
                r.failCode = code;
                r.failMessage = message;
                r.notifyAll();
                return true;
            }
        }
        r.broken = true;
        r.queue.offer(FAIL);
        return true;
    }

    /**
     * The page is gone (plugin destroyed, WebView closed, the page loading again): every open request fails and ends,
     * also one whose writer waits on a WebView that stopped reading.
     */
    public void closeAll() {
        for (Request r : open.values()) {
            synchronized (r) {
                if (r.state == State.WAITING) {
                    r.state = State.FAILED;
                    r.failCode = "closed";
                    r.failMessage = "Service Unavailable";
                    r.notifyAll();
                    continue;
                }
            }
            r.broken = true;
            r.queue.offer(FAIL);
            if (r.writeSince != 0) r.dropSource();
        }
        open.clear();
    }

    // ---------------------------------------------------------------------------------------------- the watchdog

    /** One daemon thread while any writer runs: cancels requests whose reader stalled (see STALL_MS). */
    private void watch() {
        if (stallMs <= 0 || !watching.compareAndSet(false, true)) return;
        Thread t = new Thread(() -> {
            long tick = Math.max(5, Math.min(1000, stallMs / 4));
            try {
                while (writers.get() > 0) {
                    synchronized (watchLock) {
                        if (writers.get() > 0) watchLock.wait(tick);
                    }
                    if (writers.get() > 0) checkStalls(System.nanoTime());
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                watching.set(false);
                // a writer that started as this one was leaving
                if (writers.get() > 0) watch();
            }
        }, "hc-remote-watchdog");
        t.setDaemon(true);
        t.start();
    }

    /** cancels every request whose writer waits on a reader that took nothing for stallMs (now: System.nanoTime()) */
    void checkStalls(long now) {
        long limit = TimeUnit.MILLISECONDS.toNanos(stallMs);
        for (Request r : open.values()) {
            long since = r.writeSince;
            if (since == 0) continue;
            long read = r.readAt;
            if (read != 0 && read - since > 0) since = read;
            if (now - since < limit) continue;
            r.cancel();
            r.dropSource();
        }
    }

    private void protocolError(Request r, String why) {
        boolean wasWaiting;
        synchronized (r) {
            wasWaiting = r.state == State.WAITING;
            if (wasWaiting) {
                r.state = State.FAILED;
                r.failCode = "protocol";
                r.failMessage = "Bad Gateway";
                r.notifyAll();
            }
        }
        if (!wasWaiting) {
            r.broken = true;
            r.queue.offer(FAIL);
        }
        if (r.cancelSent.compareAndSet(false, true)) events.cancel(r.id);
    }

    // ---------------------------------------------------------------------------------------------- helpers

    static boolean validId(String s) {
        return s != null && ID.matcher(s).matches() && !".".equals(s) && !"..".equals(s);
    }

    /**
     * "bytes=a-b" -> {a, b}, "bytes=a-" -> {a, -1}; null = no range to honor (none, suffix, several, malformed): the
     * whole file is answered, as HTTP allows.
     */
    static long[] parseRange(String header) {
        if (header == null) return null;
        String h = header.trim();
        if (!h.startsWith("bytes=") || h.contains(",")) return null;
        String spec = h.substring(6).trim();
        int dash = spec.indexOf('-');
        if (dash <= 0) return null;
        try {
            long start = Long.parseLong(spec.substring(0, dash).trim());
            String b = spec.substring(dash + 1).trim();
            if (start < 0) return null;
            if (b.isEmpty()) return new long[] { start, -1 };
            long end = Long.parseLong(b);
            if (end < start) return null;
            return new long[] { start, end };
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** The page's head checked against what was asked; null = a protocol error. Only audio/video types pass. */
    static Head checkHead(long total, long start, long end, String mime, long[] asked) {
        if (total < 0) return null;
        if (total == 0) {
            if (start != 0 || end != -1 || asked != null) return null;
        } else {
            if (start < 0 || start > end || end >= total) return null;
            if (asked != null) {
                if (start != asked[0]) return null;
                if (asked[1] >= 0 && end > asked[1]) return null;
            } else if (start != 0 || end != total - 1) {
                return null;
            }
        }
        String m = mime == null ? "" : mime.trim().toLowerCase(java.util.Locale.ROOT);
        boolean media = m.length() <= 100 && m.matches("(audio|video)/[a-z0-9][a-z0-9.+-]*(\\s*;\\s*[a-z0-9-]+=(\"[^\"]*\"|[a-z0-9.+-]+))*");
        return new Head(total, start, end, media ? m : "application/octet-stream");
    }

    /** The status a fail code answers with before any bytes went out. */
    static int failStatus(String code) {
        if (code == null) return 502;
        switch (code) {
            case "not_found":
                return 404;
            case "not_sharing":
                return 403;
            case "bad_range":
                return 416;
            case "busy":
            case "closed":
                return 503;
            case "timeout":
            // the serving device's music folder, or the device itself, took too long to read the song
            case "read_timeout":
            case "slow_read":
                return 504;
            default:
                return 502;
        }
    }

    static String reason(int status) {
        switch (status) {
            case 403:
                return "Forbidden";
            case 404:
                return "Not Found";
            case 405:
                return "Method Not Allowed";
            case 416:
                return "Range Not Satisfiable";
            case 500:
                return "Internal Server Error";
            case 503:
                return "Service Unavailable";
            case 504:
                return "Gateway Timeout";
            default:
                return "Bad Gateway";
        }
    }

    static Answer text(int status, String message) {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("Cache-Control", "no-store");
        h.put("X-Content-Type-Options", "nosniff");
        String body = message == null ? reason(status) : message;
        return new Answer(status, reason(status), "text/plain", h, new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }
}
