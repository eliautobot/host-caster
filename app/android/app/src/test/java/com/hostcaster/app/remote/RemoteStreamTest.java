package com.hostcaster.app.remote;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

/**
 * RemoteStream on the JVM (no Android): head wait and timeout, range math, status and headers, the pipe body, consumed
 * every 256 KB, cancel when the reader lets go, end/fail, closeAll, and no request or writer thread left after 100
 * seeks. Run: ./gradlew testDebugUnitTest, or plain javac/java with junit 4 (see .work/share-native.md).
 */
public class RemoteStreamTest {

    static final String TOKEN = "t0k3n";

    /** What the page heard. */
    static final class Heard implements RemoteStream.Events {

        final List<Object[]> requests = Collections.synchronizedList(new ArrayList<>());
        final List<long[]> consumed = Collections.synchronizedList(new ArrayList<>());
        final List<String> consumedReq = Collections.synchronizedList(new ArrayList<>());
        final List<String> cancels = Collections.synchronizedList(new ArrayList<>());

        @Override
        public void request(String req, String song, long start, Long end) {
            requests.add(new Object[] { req, song, start, end });
        }

        @Override
        public void consumed(String req, long bytes) {
            consumedReq.add(req);
            consumed.add(new long[] { bytes });
        }

        @Override
        public void cancel(String req) {
            cancels.add(req);
        }

        String lastReq() throws InterruptedException {
            for (int i = 0; i < 200 && requests.isEmpty(); i++) Thread.sleep(10);
            return (String) requests.get(requests.size() - 1)[0];
        }

        long consumedFor(String req) {
            long n = 0;
            synchronized (consumed) {
                for (int i = 0; i < consumed.size(); i++) if (consumedReq.get(i).equals(req)) n += consumed.get(i)[0];
            }
            return n;
        }
    }

    /** A JVM pipe like the OS pipe RemotePlugin uses (64 KB buffer). */
    static RemoteStream.PipeFactory javaPipes() {
        return () -> {
            PipedInputStream in = new PipedInputStream(64 * 1024);
            PipedOutputStream out = new PipedOutputStream(in);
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
        };
    }

    static byte[] song(int n) {
        byte[] b = new byte[n];
        for (int i = 0; i < n; i++) b[i] = (byte) ((i * 31 + (i >> 8)) & 255);
        return b;
    }

    static byte[] slice(byte[] b, int from, int to) {
        byte[] out = new byte[to - from];
        System.arraycopy(b, from, out, 0, out.length);
        return out;
    }

    /** serve() on its own thread, like the WebView's IO thread */
    static CompletableFuture<RemoteStream.Answer> ask(RemoteStream rs, String path, String range) {
        return CompletableFuture.supplyAsync(() -> rs.serve(path, "GET", range, true));
    }

    static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) >= 0; ) out.write(buf, 0, n);
        in.close();
        return out.toByteArray();
    }

    static int remoteThreads() {
        int threads = 0;
        for (Thread th : Thread.getAllStackTraces().keySet()) if (th.isAlive() && th.getName().startsWith("hc-remote-")) threads++;
        return threads;
    }

    static void waitFor(java.util.function.BooleanSupplier ok, long ms) throws InterruptedException {
        long until = System.currentTimeMillis() + ms;
        while (!ok.getAsBoolean() && System.currentTimeMillis() < until) Thread.sleep(5);
    }

    @Test
    public void rangesAndHeads() {
        assertArrayEquals(new long[] { 0, -1 }, RemoteStream.parseRange("bytes=0-"));
        assertArrayEquals(new long[] { 1000, 1999 }, RemoteStream.parseRange("bytes=1000-1999"));
        assertNull(RemoteStream.parseRange(null));
        assertNull(RemoteStream.parseRange("bytes=-500"));
        assertNull(RemoteStream.parseRange("bytes=0-1,4-5"));
        assertNull(RemoteStream.parseRange("bytes=9-3"));
        assertNotNull(RemoteStream.checkHead(100, 10, 99, "audio/flac", new long[] { 10, -1 }));
        assertNull(RemoteStream.checkHead(100, 0, 99, "audio/flac", new long[] { 10, -1 }));
        assertNull(RemoteStream.checkHead(100, 10, 60, "audio/flac", new long[] { 10, 50 }));
        assertNull(RemoteStream.checkHead(100, 0, 49, "audio/flac", null));
        assertEquals("application/octet-stream", RemoteStream.checkHead(100, 0, 99, "text/html", null).mime);
        assertEquals(404, RemoteStream.failStatus("not_found"));
        assertEquals(416, RemoteStream.failStatus("bad_range"));
        assertEquals(503, RemoteStream.failStatus("busy"));
        assertEquals(504, RemoteStream.failStatus("read_timeout"));
        assertEquals(504, RemoteStream.failStatus("slow_read"));
        assertEquals(502, RemoteStream.failStatus("no_answer"));
        assertEquals(502, RemoteStream.failStatus("anything"));
        assertTrue(RemoteStream.validId("9b2c-1f"));
        assertFalse(RemoteStream.validId(".."));
    }

    /**
     * What the Android WebView does with an answer to a Range request (seen on a OnePlus 9 Pro, WebView 157): it asks the
     * stream how many bytes it has, checks the range against that, then skips to the range's first byte before reading,
     * even though the 206 already starts there. The skip must not eat the song (every seek failed before).
     */
    @Test
    public void theWebViewsOwnSkipToTheRangeStartOnlyMovesAPosition() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        byte[] bytes = song(200_000);
        for (long[] range : new long[][] { { 150_000, -1 }, { 60_000, 125_535 }, { 199_000, -1 } }) {
            int from = (int) range[0];
            int to = range[1] < 0 ? bytes.length : (int) range[1] + 1;
            String header = "bytes=" + from + "-" + (range[1] < 0 ? "" : String.valueOf(range[1]));
            int before = heard.requests.size();
            CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s42", header);
            for (int i = 0; i < 200 && heard.requests.size() == before; i++) Thread.sleep(5);
            String req = heard.lastReq();
            assertTrue(rs.head(req, bytes.length, from, to - 1, "audio/ogg"));
            RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
            assertEquals(206, a.status);
            // the WebView's range step: size first (the whole file from here), then the skip, then the reads
            assertEquals(bytes.length, a.body.available());
            long left = from;
            while (left > 0) {
                long k = a.body.skip(left);
                assertTrue("skip moved", k > 0);
                left -= k;
            }
            for (int at = from; at < to; at += 7000) assertTrue(rs.chunk(req, slice(bytes, at, Math.min(to, at + 7000))));
            assertTrue(rs.end(req));
            assertArrayEquals(slice(bytes, from, to), readAll(a.body));
        }
        waitFor(() -> rs.size() == 0 && rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.size());
        assertTrue(heard.cancels.isEmpty());
    }

    @Test
    public void rangedRequestGets206AndThePagesBytes() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        assertEquals("/_hostcaster_remote_/" + TOKEN + "/", rs.base());
        byte[] bytes = song(10_000);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s42", "bytes=1000-2999");
        String req = heard.lastReq();
        Object[] r = heard.requests.get(0);
        assertEquals("dev-1/s42", r[1]);
        assertEquals(1000L, r[2]);
        assertEquals(2999L, r[3]);
        assertTrue(rs.head(req, 10_000, 1000, 2999, "audio/mpeg"));
        for (int at = 1000; at < 3000; at += 700) assertTrue(rs.chunk(req, slice(bytes, at, Math.min(3000, at + 700))));
        assertTrue(rs.end(req));
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        assertEquals(206, a.status);
        assertEquals("audio/mpeg", a.mime);
        assertEquals("bytes 1000-2999/10000", a.headers.get("Content-Range"));
        assertEquals("2000", a.headers.get("Content-Length"));
        assertEquals("bytes", a.headers.get("Accept-Ranges"));
        assertArrayEquals(slice(bytes, 1000, 3000), readAll(a.body));
        waitFor(() -> rs.size() == 0 && rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.size());
        assertEquals(0, rs.liveWriters());
        assertTrue(heard.cancels.isEmpty());
    }

    @Test
    public void noRangeIsAWhole200AndOpenRangesEndAtTheEnd() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        byte[] bytes = song(5000);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", null);
        String req = heard.lastReq();
        assertNull(heard.requests.get(0)[3]);
        rs.head(req, 5000, 0, 4999, "audio/ogg");
        rs.chunk(req, bytes);
        rs.end(req);
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        assertEquals(200, a.status);
        assertNull(a.headers.get("Content-Range"));
        assertArrayEquals(bytes, readAll(a.body));
    }

    @Test
    public void noHeadIn30sIs504AndThePageDropsIt() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 150);
        RemoteStream.Answer a = rs.serve(TOKEN + "/dev-1/s1", "GET", "bytes=0-", true);
        assertEquals(504, a.status);
        assertEquals(1, heard.cancels.size());
        assertEquals(0, rs.size());
        assertFalse(rs.head((String) heard.requests.get(0)[0], 10, 0, 9, "audio/mpeg"));
    }

    @Test
    public void refusalsAndFailsBeforeTheHead() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        assertEquals(403, rs.serve("wrong/dev-1/s1", "GET", null, true).status);
        assertEquals(404, rs.serve(TOKEN + "/dev-1/..", "GET", null, true).status);
        assertEquals(403, rs.serve(TOKEN + "/dev-1", "GET", null, true).status);
        assertEquals(503, rs.serve(TOKEN + "/dev-1/s1", "GET", null, false).status);
        assertEquals(405, rs.serve(TOKEN + "/dev-1/s1", "POST", null, true).status);
        String[][] cases = { { "not_found", "404" }, { "bad_range", "416" }, { "busy", "503" }, { "offline", "502" } };
        for (String[] c : cases) {
            int before = heard.requests.size();
            CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-");
            waitFor(() -> heard.requests.size() > before, 2000);
            rs.fail((String) heard.requests.get(heard.requests.size() - 1)[0], c[0], "nope");
            assertEquals(c[0], Integer.parseInt(c[1]), f.get(5, TimeUnit.SECONDS).status);
        }
        assertEquals(0, rs.size());
    }

    @Test
    public void consumedEvery256KbAndCancelWhenTheReaderLetsGo() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        int total = 4 * 1024 * 1024;
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/big", "bytes=0-");
        String req = heard.lastReq();
        rs.head(req, total, 0, total - 1, "audio/flac");
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        // the page sends 1 MB (its credit) in 64 KB chunks, from the "plugin thread": never blocks
        long t = System.nanoTime();
        for (int i = 0; i < 16; i++) assertTrue(rs.chunk(req, new byte[64 * 1024]));
        assertTrue("chunk() must not block", System.nanoTime() - t < TimeUnit.MILLISECONDS.toNanos(500));
        byte[] buf = new byte[64 * 1024];
        int got = 0;
        while (got < 1024 * 1024) got += a.body.read(buf);
        waitFor(() -> heard.consumedFor(req) >= 1024 * 1024 - 64 * 1024, 3000);
        long reported = heard.consumedFor(req);
        assertTrue("consumed reported: " + reported, reported >= 1024 * 1024 - 64 * 1024 && reported <= 1024 * 1024);
        synchronized (heard.consumed) {
            for (int i = 0; i < heard.consumed.size() - 1; i++) assertTrue(heard.consumed.get(i)[0] >= RemoteStream.CONSUMED_STEP);
        }
        a.body.close();
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(Collections.singletonList(req), heard.cancels);
        assertEquals(0, rs.size());
        assertEquals(0, rs.liveWriters());
        assertFalse("chunks after the cancel are dropped", rs.chunk(req, new byte[10]));
    }

    @Test
    public void aSmallWindowNeverStallsConsumedComesWhenTheChunksRunDry() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        int total = 600 * 1024;
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-");
        String req = heard.lastReq();
        rs.head(req, total, 0, total - 1, "audio/mpeg");
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        // a page with a 100 KB window: it sends again only when told what was consumed
        int window = 100 * 1024;
        CompletableFuture<byte[]> reader = CompletableFuture.supplyAsync(() -> {
            try {
                return readAll(a.body);
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
        });
        long sent = 0;
        while (sent < total) {
            long credit = heard.consumedFor(req) + window - sent;
            if (credit <= 0) {
                Thread.sleep(5);
                continue;
            }
            int n = (int) Math.min(Math.min(credit, 32 * 1024), total - sent);
            rs.chunk(req, new byte[n]);
            sent += n;
        }
        rs.end(req);
        assertEquals(total, reader.get(10, TimeUnit.SECONDS).length);
    }

    @Test
    public void aFailAfterTheHeadBreaksTheBodyAShortEndToo() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-99");
        String req = heard.lastReq();
        rs.head(req, 1000, 0, 99, "audio/mpeg");
        rs.chunk(req, new byte[40]);
        rs.fail(req, "read_failed", "disk");
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        try {
            readAll(a.body);
            fail("a broken body must end with an error");
        } catch (IOException expected) {
            // the WebView sees a network error and asks again
        }
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> g = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-99");
        String req2 = heard.lastReq();
        rs.head(req2, 1000, 0, 99, "audio/mpeg");
        rs.chunk(req2, new byte[40]);
        rs.end(req2);
        try {
            readAll(g.get(5, TimeUnit.SECONDS).body);
            fail("a short body must end with an error");
        } catch (IOException expected) {
            // short
        }
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.size());
        assertTrue("no cancel for requests the page ended itself", heard.cancels.isEmpty());
    }

    @Test
    public void protocolErrors() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", null);
        String req = heard.lastReq();
        assertFalse(rs.chunk(req, new byte[4]));
        assertEquals(502, f.get(5, TimeUnit.SECONDS).status);
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> g = ask(rs, TOKEN + "/dev-1/s1", "bytes=50-");
        String req2 = heard.lastReq();
        assertFalse(rs.head(req2, 100, 0, 99, "audio/mpeg"));
        assertEquals(502, g.get(5, TimeUnit.SECONDS).status);
        assertEquals(0, rs.size());
    }

    @Test
    public void aReaderThatTakesNothingIsCancelledByTheWatchdogASlowOneIsNot() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000, 200);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-");
        String req = heard.lastReq();
        assertTrue(rs.head(req, 1_000_000, 0, 999_999, "audio/mpeg"));
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        // more than the 64 KB pipe: the writer waits on a WebView that never reads (a late answer it dropped)
        assertTrue(rs.chunk(req, new byte[200_000]));
        Thread.sleep(100);
        assertFalse(heard.cancels.contains(req));
        waitFor(() -> heard.cancels.contains(req), 3000);
        assertTrue("the page hears cancel", heard.cancels.contains(req));
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.liveWriters());
        assertEquals(0, rs.size());
        assertNotNull(a);

        // a reader that keeps taking a little (an element reading at playback speed) is never cancelled
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> g = ask(rs, TOKEN + "/dev-1/s2", "bytes=0-");
        String req2 = heard.lastReq();
        assertTrue(rs.head(req2, 300_000, 0, 299_999, "audio/mpeg"));
        RemoteStream.Answer b = g.get(5, TimeUnit.SECONDS);
        assertTrue(rs.chunk(req2, song(300_000)));
        byte[] buf = new byte[16 * 1024];
        int got = 0;
        long until = System.currentTimeMillis() + 10_000;
        while (got < 300_000 && System.currentTimeMillis() < until) {
            int n = b.body.read(buf);
            if (n < 0) break;
            got += n;
            Thread.sleep(25);
        }
        assertEquals(300_000, got);
        assertFalse(heard.cancels.contains(req2));
        assertEquals(-1, b.body.read(buf));
        b.body.close();
    }

    @Test
    public void theBodyHoldsToTheHeadsLength() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        // the last byte came and no end: the body ends by itself
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=10-109");
        String req = heard.lastReq();
        assertTrue(rs.head(req, 1000, 10, 109, "audio/mpeg"));
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        byte[] s = song(1000);
        assertTrue(rs.chunk(req, slice(s, 10, 60)));
        assertTrue(rs.chunk(req, slice(s, 60, 110)));
        CompletableFuture<byte[]> body = CompletableFuture.supplyAsync(() -> {
            try {
                return readAll(a.body);
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
        });
        assertArrayEquals(slice(s, 10, 110), body.get(5, TimeUnit.SECONDS));
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.liveWriters());
        assertFalse(rs.end(req)); // over already
        assertFalse(heard.cancels.contains(req));

        // more bytes than the head said: refused, the body breaks, the page hears cancel
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> g = ask(rs, TOKEN + "/dev-1/s2", "bytes=0-99");
        String req2 = heard.lastReq();
        assertTrue(rs.head(req2, 1000, 0, 99, "audio/mpeg"));
        RemoteStream.Answer b = g.get(5, TimeUnit.SECONDS);
        assertTrue(rs.chunk(req2, new byte[60]));
        assertFalse(rs.chunk(req2, new byte[60]));
        assertTrue(heard.cancels.contains(req2));
        try {
            readAll(b.body);
            fail("the body must break");
        } catch (IOException expected) {
            // more than announced
        }
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.size());
    }

    @Test
    public void closeAllAlsoEndsAWriterWaitingOnAReaderThatStopped() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-");
        String req = heard.lastReq();
        assertTrue(rs.head(req, 1_000_000, 0, 999_999, "audio/mpeg"));
        assertNotNull(f.get(5, TimeUnit.SECONDS));
        assertTrue(rs.chunk(req, new byte[200_000]));
        Thread.sleep(50);
        assertEquals(1, rs.liveWriters());
        // the page starts loading again (DeviceMusicStream.onPageStarted)
        rs.closeAll();
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.liveWriters());
        assertEquals(0, rs.size());
    }

    @Test
    public void closeAllEndsEverything() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        CompletableFuture<RemoteStream.Answer> waiting = ask(rs, TOKEN + "/dev-1/s1", "bytes=0-");
        String w = heard.lastReq();
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> streaming = ask(rs, TOKEN + "/dev-1/s2", "bytes=0-");
        String s = heard.lastReq();
        rs.head(s, 100, 0, 99, "audio/mpeg");
        rs.chunk(s, new byte[10]);
        RemoteStream.Answer a = streaming.get(5, TimeUnit.SECONDS);
        rs.closeAll();
        assertEquals(503, waiting.get(5, TimeUnit.SECONDS).status);
        try {
            readAll(a.body);
            fail("the body must break");
        } catch (IOException expected) {
            // closed
        }
        waitFor(() -> rs.liveWriters() == 0, 3000);
        assertEquals(0, rs.size());
        assertEquals(0, rs.liveWriters());
        assertNotNull(w);
    }

    @Test
    public void headOnlyAndEmptySongs() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        CompletableFuture<RemoteStream.Answer> f = CompletableFuture.supplyAsync(() -> rs.serve(TOKEN + "/dev-1/s1", "HEAD", null, true));
        String req = heard.lastReq();
        rs.head(req, 300, 0, 299, "audio/ogg");
        RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
        assertEquals(200, a.status);
        assertEquals("300", a.headers.get("Content-Length"));
        assertTrue(heard.cancels.contains(req));
        heard.requests.clear();
        CompletableFuture<RemoteStream.Answer> g = ask(rs, TOKEN + "/dev-1/s2", null);
        String req2 = heard.lastReq();
        rs.head(req2, 0, 0, -1, "audio/ogg");
        assertEquals(0, readAll(g.get(5, TimeUnit.SECONDS).body).length);
        assertEquals(0, rs.size());
    }

    @Test
    public void hundredSeeksLeaveNothingOpen() throws Exception {
        Heard heard = new Heard();
        RemoteStream rs = new RemoteStream(TOKEN, heard, javaPipes(), 5000);
        byte[] bytes = song(2_000_000);
        for (int i = 0; i < 100; i++) {
            int start = (i * 19_997) % 1_500_000;
            int before = heard.requests.size();
            CompletableFuture<RemoteStream.Answer> f = ask(rs, TOKEN + "/dev-1/s1", "bytes=" + start + "-");
            waitFor(() -> heard.requests.size() > before, 2000);
            String req = (String) heard.requests.get(heard.requests.size() - 1)[0];
            rs.head(req, bytes.length, start, bytes.length - 1, "audio/mpeg");
            rs.chunk(req, slice(bytes, start, start + 128 * 1024));
            RemoteStream.Answer a = f.get(5, TimeUnit.SECONDS);
            byte[] buf = new byte[16 * 1024];
            int n = a.body.read(buf);
            assertTrue(n > 0);
            assertEquals(bytes[start], buf[0]);
            a.body.close(); // the media element seeks: the WebView lets go
        }
        waitFor(() -> rs.liveWriters() == 0 && rs.size() == 0, 5000);
        assertEquals(0, rs.size());
        assertEquals(0, rs.liveWriters());
        assertEquals(100, heard.cancels.size());
        // the writers, and the watchdog that ends with the last of them
        waitFor(() -> remoteThreads() == 0, 2000);
        assertEquals(0, remoteThreads());
    }
}
