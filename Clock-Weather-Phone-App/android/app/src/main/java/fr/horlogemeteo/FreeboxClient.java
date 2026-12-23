package fr.horlogemeteo;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Freebox OS API client (https://dev.freebox.fr/sdk/os/), used to share the thermometer readings
 * between phones: the phone near the thermometers writes them to a small file on the Freebox disk,
 * another phone (away from home, for instance) reads that file.
 *
 * Plain Java (no Android classes) so that it can be tested on a computer against a fake Freebox.
 * All methods block: call them from a background thread.
 */
final class FreeboxClient {

    /** Settings kept between runs (SharedPreferences on the phone). */
    interface Store {
        String get(String key);
        void put(String key, String value);
    }

    /** Error with a short code the page turns into a sentence. */
    static final class FbxException extends Exception {
        final String code;

        FbxException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    interface Progress {
        void update(String status);
    }

    static final String APP_ID = "fr.horlogemeteo";
    static final String DIR_NAME = "HorlogeMeteo";
    static final String FILE_NAME = "thermometres.json";

    private static final String KEY_TOKEN = "fbx_app_token";
    private static final String KEY_API = "fbx_api";
    private static final String KEY_ROOT = "fbx_root";
    private static final int TIMEOUT_MS = 8000;

    private final Store store;
    private final SSLSocketFactory ssl;
    /** Where the Freebox answers on the home network, e.g. "https://mafreebox.freebox.fr". */
    private final String[] localBases;
    private String session;
    private String sessionBase; // API root that answered, e.g. "https://xxx.fbxos.fr:12345/api/v8/"

    FreeboxClient(Store store, SSLSocketFactory ssl, String... localBases) {
        this.store = store;
        this.ssl = ssl;
        this.localBases = localBases;
    }

    boolean isPaired() {
        return store.get(KEY_TOKEN) != null && store.get(KEY_API) != null;
    }

    void forget() {
        store.put(KEY_TOKEN, null);
        store.put(KEY_API, null);
        store.put(KEY_ROOT, null);
        session = null;
        sessionBase = null;
    }

    /** {paired, name, domain, remote} for the settings. */
    JSONObject info() throws JSONException {
        JSONObject out = new JSONObject();
        out.put("paired", isPaired());
        String api = store.get(KEY_API);
        if (api != null) {
            JSONObject a = new JSONObject(api);
            out.put("name", a.optString("device_name", "Freebox"));
            out.put("domain", a.optString("api_domain", ""));
            out.put("remote", a.optBoolean("https_available", false));
        }
        return out;
    }

    // ------------------------------------------------------------------ pairing

    /**
     * Asks the Freebox for an app token; the user has to accept on the Freebox (front screen).
     * Only possible from the home network. Returns the permissions of the new session.
     */
    JSONObject pair(String appName, String appVersion, String deviceName, Progress progress)
            throws FbxException, IOException, JSONException, InterruptedException {
        JSONObject api = null;
        String local = null;
        IOException last = null;
        for (String base : localBases) {
            try {
                // not wrapped in {"success":…} like the rest of the API
                api = new JSONObject(new String(http("GET", base + "/api_version", null, null), StandardCharsets.UTF_8));
                local = base;
                break;
            } catch (IOException | FbxException | JSONException e) {
                last = e instanceof IOException ? (IOException) e : new IOException(e);
            }
        }
        if (api == null || !api.has("api_version")) throw new FbxException("not_home", last == null ? "" : last.toString());
        String root = local + apiPath(api);

        JSONObject req = new JSONObject();
        req.put("app_id", APP_ID);
        req.put("app_name", appName);
        req.put("app_version", appVersion);
        req.put("device_name", deviceName);
        JSONObject res = result(httpJson("POST", root + "login/authorize/", req, null));
        String token = res.getString("app_token");
        int track = res.getInt("track_id");
        progress.update("pending");
        long end = System.currentTimeMillis() + 3 * 60_000;
        while (true) {
            String status = result(httpJson("GET", root + "login/authorize/" + track, null, null))
                    .optString("status", "unknown");
            if ("granted".equals(status)) break;
            if (!"pending".equals(status)) throw new FbxException(status, "authorization " + status);
            if (System.currentTimeMillis() > end) throw new FbxException("timeout", "authorization timeout");
            Thread.sleep(1500);
        }
        store.put(KEY_TOKEN, token);
        store.put(KEY_API, api.toString());
        store.put(KEY_ROOT, null);
        session = null;
        return openSession();
    }

    // ------------------------------------------------------------------ session

    /** Opens a session (remote address first, then home network). Returns the permissions. */
    JSONObject openSession() throws FbxException, IOException, JSONException {
        String token = store.get(KEY_TOKEN);
        String apiJson = store.get(KEY_API);
        if (token == null || apiJson == null) throw new FbxException("not_paired", "not paired");
        JSONObject api = new JSONObject(apiJson);
        String path = apiPath(api);
        IOException last = null;
        for (String base : candidateBases(api)) {
            String root = base + path;
            JSONObject challenge;
            try {
                challenge = result(httpJson("GET", root + "login/", null, null));
            } catch (IOException e) {
                last = e;
                continue;
            }
            JSONObject req = new JSONObject();
            req.put("app_id", APP_ID);
            req.put("password", hmacSha1(token, challenge.getString("challenge")));
            JSONObject res = result(httpJson("POST", root + "login/session/", req, null));
            session = res.getString("session_token");
            sessionBase = root;
            JSONObject perms = res.optJSONObject("permissions");
            return perms == null ? new JSONObject() : perms;
        }
        throw new FbxException("unreachable", last == null ? "" : last.toString());
    }

    private String[] candidateBases(JSONObject api) {
        String domain = api.optString("api_domain", "");
        boolean remote = api.optBoolean("https_available", false) && !domain.isEmpty();
        String[] out = new String[localBases.length + (remote ? 1 : 0)];
        int i = 0;
        if (remote) out[i++] = "https://" + domain + ":" + api.optInt("https_port", 443);
        for (String b : localBases) out[i++] = b;
        return out;
    }

    private static String apiPath(JSONObject api) {
        String base = api.optString("api_base_url", "/api/");
        if (!base.endsWith("/")) base += "/";
        String version = api.optString("api_version", "4.0");
        int dot = version.indexOf('.');
        return base + "v" + (dot > 0 ? version.substring(0, dot) : version) + "/";
    }

    private JSONObject call(String method, String path, JSONObject body) throws FbxException, IOException, JSONException {
        if (session == null) openSession();
        try {
            return httpJson(method, sessionBase + path, body, session);
        } catch (FbxException e) {
            if (!"auth_required".equals(e.code)) throw e;
            openSession(); // session expired
            return httpJson(method, sessionBase + path, body, session);
        }
    }

    // ------------------------------------------------------------------ files

    /** Writes the readings file (creates the folder if needed). */
    void publish(String content) throws FbxException, IOException, JSONException {
        String dir = folder();
        upload(dir, FILE_NAME, content.getBytes(StandardCharsets.UTF_8));
    }

    /** Reads the readings file, or throws FbxException("not_found"). */
    String read() throws FbxException, IOException, JSONException {
        if (session == null) openSession();
        String path = sessionBase + "dl/" + b64(folder() + "/" + FILE_NAME);
        try {
            return new String(http("GET", path, null, session), StandardCharsets.UTF_8);
        } catch (FbxException e) {
            if (!"auth_required".equals(e.code)) throw e;
            openSession();
            return new String(http("GET", sessionBase + "dl/" + b64(folder() + "/" + FILE_NAME), null, session),
                    StandardCharsets.UTF_8);
        }
    }

    /** "/<first disk>/HorlogeMeteo", created on first use. */
    private String folder() throws FbxException, IOException, JSONException {
        String root = store.get(KEY_ROOT);
        if (root == null) {
            JSONArray disks = result2(call("GET", "fs/ls/" + b64("/"), null));
            for (int i = 0; disks != null && i < disks.length(); i++) {
                JSONObject d = disks.getJSONObject(i);
                if ("dir".equals(d.optString("type")) && !d.optBoolean("hidden")) {
                    root = "/" + d.getString("name");
                    break;
                }
            }
            if (root == null) throw new FbxException("no_disk", "no disk on the Freebox");
            JSONObject mk = new JSONObject();
            mk.put("parent", b64(root));
            mk.put("dirname", DIR_NAME);
            try {
                call("POST", "fs/mkdir/", mk);
            } catch (FbxException e) {
                try {
                    call("GET", "fs/info/" + b64(root + "/" + DIR_NAME), null); // already there: fine
                } catch (FbxException notThere) {
                    throw e;
                }
            }
            store.put(KEY_ROOT, root);
        }
        return root + "/" + DIR_NAME;
    }

    // ------------------------------------------------------------------ upload (WebSocket)

    private void upload(String dir, String name, byte[] data) throws FbxException, IOException, JSONException {
        if (session == null) openSession();
        try {
            uploadOnce(dir, name, data);
        } catch (FbxException e) {
            if (!"auth_required".equals(e.code)) throw e;
            openSession();
            uploadOnce(dir, name, data);
        }
    }

    private void uploadOnce(String dir, String name, byte[] data) throws FbxException, IOException, JSONException {
        URL url = new URL(sessionBase + "ws/upload");
        boolean secure = "https".equals(url.getProtocol());
        int port = url.getPort() > 0 ? url.getPort() : (secure ? 443 : 80);
        Socket socket;
        if (secure) {
            Socket raw = new Socket();
            raw.connect(new InetSocketAddress(url.getHost(), port), TIMEOUT_MS);
            SSLSocket s = (SSLSocket) ssl.createSocket(raw, url.getHost(), port, true);
            SSLParameters p = s.getSSLParameters();
            p.setEndpointIdentificationAlgorithm("HTTPS"); // check the certificate is for this host
            s.setSSLParameters(p);
            s.startHandshake();
            socket = s;
        } else {
            socket = new Socket();
            socket.connect(new InetSocketAddress(url.getHost(), port), TIMEOUT_MS);
        }
        try (Socket sock = socket) {
            sock.setSoTimeout(TIMEOUT_MS);
            WebSocket ws = new WebSocket(sock.getInputStream(), sock.getOutputStream());
            ws.handshake(url.getHost() + (url.getPort() > 0 ? ":" + url.getPort() : ""), url.getFile(), session);

            JSONObject start = new JSONObject();
            start.put("action", "upload_start");
            start.put("request_id", 1);
            start.put("size", data.length);
            start.put("dirname", b64(dir));
            start.put("filename", name);
            start.put("force", "overwrite");
            ws.sendText(start.toString());
            expect(ws, "upload_start");
            ws.sendBinary(data);
            expect(ws, "upload_data");
            JSONObject fin = new JSONObject();
            fin.put("action", "upload_finalize");
            fin.put("request_id", 1);
            ws.sendText(fin.toString());
            expect(ws, "upload_finalize");
            ws.close();
        }
    }

    /** Waits for the answer to `action`; throws its error if it failed. */
    private static void expect(WebSocket ws, String action) throws IOException, FbxException, JSONException {
        while (true) {
            String msg = ws.readText();
            JSONObject o = new JSONObject(msg);
            if (!action.equals(o.optString("action"))) continue;
            if (!o.optBoolean("success", false)) {
                throw new FbxException(o.optString("error_code", "upload_failed"), o.optString("msg", msg));
            }
            return;
        }
    }

    /** Minimal WebSocket client (RFC 6455): enough for the Freebox upload API. */
    static final class WebSocket {
        private final InputStream in;
        private final OutputStream out;
        private final SecureRandom random = new SecureRandom();

        WebSocket(InputStream in, OutputStream out) {
            this.in = in;
            this.out = out;
        }

        void handshake(String host, String path, String auth) throws IOException, FbxException {
            byte[] nonce = new byte[16];
            random.nextBytes(nonce);
            String req = "GET " + path + " HTTP/1.1\r\n"
                    + "Host: " + host + "\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + Base64.getEncoder().encodeToString(nonce) + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n"
                    + "X-Fbx-App-Auth: " + auth + "\r\n\r\n";
            out.write(req.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            ByteArrayOutputStream head = new ByteArrayOutputStream();
            int state = 0;
            while (state < 4) {
                int b = in.read();
                if (b < 0) throw new EOFException("websocket handshake");
                head.write(b);
                state = (b == (state % 2 == 0 ? '\r' : '\n')) ? state + 1 : (b == '\r' ? 1 : 0);
                if (head.size() > 16384) throw new IOException("websocket handshake too long");
            }
            String status = head.toString("ISO-8859-1").split("\r\n", 2)[0];
            if (!status.contains(" 101")) {
                throw new FbxException(status.contains(" 403") ? "auth_required" : "upload_failed", status);
            }
        }

        void sendText(String s) throws IOException {
            send(0x1, s.getBytes(StandardCharsets.UTF_8));
        }

        void sendBinary(byte[] b) throws IOException {
            send(0x2, b);
        }

        void close() throws IOException {
            send(0x8, new byte[0]);
        }

        private synchronized void send(int opcode, byte[] payload) throws IOException {
            ByteArrayOutputStream f = new ByteArrayOutputStream(payload.length + 14);
            f.write(0x80 | opcode);
            int n = payload.length;
            if (n < 126) {
                f.write(0x80 | n);
            } else if (n < 65536) {
                f.write(0x80 | 126);
                f.write(n >> 8);
                f.write(n);
            } else {
                f.write(0x80 | 127);
                for (int i = 7; i >= 0; i--) f.write((int) ((long) n >> (8 * i)));
            }
            byte[] mask = new byte[4];
            random.nextBytes(mask);
            f.write(mask);
            for (int i = 0; i < n; i++) f.write(payload[i] ^ mask[i & 3]);
            out.write(f.toByteArray());
            out.flush();
        }

        /** Next text message (answers pings, skips binary messages). */
        String readText() throws IOException {
            ByteArrayOutputStream msg = new ByteArrayOutputStream();
            int msgOpcode = -1;
            while (true) {
                int b0 = readByte();
                int b1 = readByte();
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0f;
                long len = b1 & 0x7f;
                if (len == 126) len = ((long) readByte() << 8) | readByte();
                else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | readByte();
                }
                byte[] mask = (b1 & 0x80) != 0 ? new byte[]{(byte) readByte(), (byte) readByte(), (byte) readByte(), (byte) readByte()} : null;
                if (len > 1 << 20) throw new IOException("websocket frame too large");
                byte[] data = new byte[(int) len];
                for (int i = 0; i < len; i++) {
                    data[i] = (byte) readByte();
                    if (mask != null) data[i] ^= mask[i & 3];
                }
                if (opcode == 0x8) throw new EOFException("websocket closed by the Freebox");
                if (opcode == 0x9) { send(0xA, data); continue; }
                if (opcode == 0xA) continue;
                if (opcode != 0) { msgOpcode = opcode; msg.reset(); }
                msg.write(data);
                if (!fin) continue;
                if (msgOpcode == 0x1) return msg.toString("UTF-8");
                msg.reset(); // binary message: not expected, ignored
            }
        }

        private int readByte() throws IOException {
            int b = in.read();
            if (b < 0) throw new EOFException("websocket closed");
            return b;
        }
    }

    // ------------------------------------------------------------------ HTTP helpers

    private JSONObject httpJson(String method, String url, JSONObject body, String auth)
            throws IOException, FbxException, JSONException {
        String text = new String(http(method, url, body == null ? null : body.toString(), auth), StandardCharsets.UTF_8);
        JSONObject o = new JSONObject(text);
        if (!o.optBoolean("success", false)) {
            throw new FbxException(o.optString("error_code", "error"), o.optString("msg", text));
        }
        return o;
    }

    private byte[] http(String method, String url, String body, String auth) throws IOException, FbxException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        if (c instanceof HttpsURLConnection) ((HttpsURLConnection) c).setSSLSocketFactory(ssl);
        c.setConnectTimeout(TIMEOUT_MS);
        c.setReadTimeout(TIMEOUT_MS);
        c.setRequestMethod(method);
        c.setInstanceFollowRedirects(false);
        if (auth != null) c.setRequestProperty("X-Fbx-App-Auth", auth);
        if (body != null) {
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try (OutputStream os = c.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }
        }
        try {
            int code = c.getResponseCode();
            InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
            byte[] data = is == null ? new byte[0] : readAll(is);
            if (code >= 400) {
                String err = "http_" + code;
                String msg = new String(data, StandardCharsets.UTF_8);
                try {
                    JSONObject o = new JSONObject(msg);
                    err = o.optString("error_code", err);
                    msg = o.optString("msg", msg);
                } catch (JSONException ignored) {
                    // not a JSON error
                }
                if (code == 404 && err.startsWith("http_")) err = "not_found";
                throw new FbxException(err, msg);
            }
            return data;
        } finally {
            c.disconnect();
        }
    }

    private static byte[] readAll(InputStream is) throws IOException {
        try (InputStream in = is) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 1 << 20) throw new IOException("answer too large");
            }
            return out.toByteArray();
        }
    }

    private static JSONObject result(JSONObject o) throws JSONException {
        return o.getJSONObject("result");
    }

    private static JSONArray result2(JSONObject o) {
        return o.optJSONArray("result");
    }

    static String b64(String path) {
        return Base64.getEncoder().encodeToString(path.getBytes(StandardCharsets.UTF_8));
    }

    static String hmacSha1(String key, String message) {
        try {
            Mac mac = Mac.getInstance("HmacSHA1");
            mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
            byte[] h = mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte x : h) sb.append(String.format("%02x", x & 0xff));
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
