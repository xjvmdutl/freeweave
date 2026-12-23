package dev.freeweave.mesh;

import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongSupplier;
import java.util.logging.Logger;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Zero-dependency FreeWeave private wiring (mesh) v1 verifier and signer for Java 17+ / Spring Boot.
 * Conforms byte-for-byte to packages/mesh/spec/mesh-v1.json.
 */
public final class FreeWeaveMesh {
  public static final String HEADER = "x-freeweave-mesh";
  public static final String PROBE_PATH = "/__freeweave/mesh";
  public static final long WINDOW_SECONDS = 60L;

  private static final Logger LOGGER = Logger.getLogger(FreeWeaveMesh.class.getName());
  private static final Pattern NAME_RE = Pattern.compile("^[A-Za-z0-9_-]+$");
  private static final Pattern HEADER_NAME_RE = Pattern.compile("^[a-z0-9-]+$");
  private static final Pattern B64URL_RE = Pattern.compile("^[A-Za-z0-9_-]+$");
  private static final Pattern TS_RE = Pattern.compile("^\\d{1,12}$");

  private FreeWeaveMesh() {}

  public enum Mode {
    OFF,
    REPORT,
    ENFORCE
  }

  public record ParsedHeader(String caller, long ts, List<String> headers, byte[] sig) {}

  public record Config(
      Mode mode,
      Map<String, List<String>> keys,
      List<String> publicPaths,
      LongSupplier nowSeconds,
      Consumer<String> log) {

    public static Config fromEnv() {
      return fromEnv(System.getenv());
    }

    public static Config fromEnv(Map<String, String> env) {
      String rawMode = env == null ? null : env.get("FREEWEAVE_MESH_MODE");
      if (rawMode == null || rawMode.isEmpty()) {
        return new Config(Mode.OFF, Map.of(), List.of(), () -> Instant.now().getEpochSecond(), LOGGER::warning);
      }
      Mode mode = "report".equals(rawMode) ? Mode.REPORT : Mode.ENFORCE;
      Map<String, List<String>> keys = parseKeysJson(env.get("FREEWEAVE_MESH_KEYS"));
      List<String> publicPaths = parseStringListJson(env.get("FREEWEAVE_MESH_PUBLIC_PATHS"));
      return new Config(mode, keys, publicPaths, () -> Instant.now().getEpochSecond(), LOGGER::warning);
    }
  }

  public record Verdict(String kind, String caller, String reason) {}

  public record Decision(String kind, String caller, int status, String body) {
    public static Decision pass(String caller) {
      return new Decision("pass", caller, 0, null);
    }

    public static Decision respond(int status, String body) {
      return new Decision("respond", null, status, body);
    }
  }

  public record Peer(String name, String url, String key) {}

  public record CallerConfig(String caller, Map<String, Peer> peers) {
    public static CallerConfig fromEnv() {
      return fromEnv(System.getenv());
    }

    @SuppressWarnings("unchecked")
    public static CallerConfig fromEnv(Map<String, String> env) {
      if (env == null) return null;
      String raw = env.get("FREEWEAVE_MESH");
      if (raw == null || raw.isEmpty()) return null;
      try {
        Object parsed = MiniJson.parse(raw);
        if (!(parsed instanceof Map<?, ?> map)) return null;
        Object callerObj = map.get("caller");
        Object peersObj = map.get("peers");
        if (!(callerObj instanceof String caller) || !(peersObj instanceof Map<?, ?> peersMap)) return null;
        Map<String, Peer> peers = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : peersMap.entrySet()) {
          if (!(entry.getKey() instanceof String name) || !(entry.getValue() instanceof Map<?, ?> p)) continue;
          if (p.get("url") instanceof String url && p.get("key") instanceof String key) {
            peers.put(name, new Peer(name, url, key));
          }
        }
        return new CallerConfig(caller, Collections.unmodifiableMap(peers));
      } catch (RuntimeException e) {
        return null;
      }
    }
  }

  /** "API.example:443" -> "api.example". */
  public static String normalizeHost(String host) {
    String s = host == null ? "" : host.trim().toLowerCase(Locale.ROOT);
    if (s.endsWith(":443")) return s.substring(0, s.length() - 4);
    if (s.endsWith(":80")) return s.substring(0, s.length() - 3);
    return s;
  }

  public static String canonical(
      String caller,
      long ts,
      String method,
      String host,
      String target,
      List<Map.Entry<String, String>> headers) {
    StringBuilder sb = new StringBuilder();
    sb.append("v1\n")
        .append(caller).append('\n')
        .append(ts).append('\n')
        .append(method.toUpperCase(Locale.ROOT)).append('\n')
        .append(normalizeHost(host)).append('\n')
        .append(target);
    for (Map.Entry<String, String> h : headers) {
      sb.append('\n').append(h.getValue() == null ? "" : h.getValue());
    }
    return sb.toString();
  }

  public static String toBase64Url(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  public static byte[] fromBase64Url(String s) {
    return Base64.getUrlDecoder().decode(s);
  }

  public static String signatureHeader(
      String key,
      String caller,
      long ts,
      String method,
      String host,
      String target,
      List<Map.Entry<String, String>> headers) {
    if (!NAME_RE.matcher(caller).matches()) {
      throw new IllegalArgumentException("mesh: invalid caller name \"" + caller + "\"");
    }
    StringBuilder hNames = new StringBuilder();
    for (int i = 0; i < headers.size(); i++) {
      String name = headers.get(i).getKey();
      if (!HEADER_NAME_RE.matcher(name).matches()) {
        throw new IllegalArgumentException("mesh: invalid header name \"" + name + "\"");
      }
      if (i > 0) hNames.append(',');
      hNames.append(name);
    }
    byte[] mac = hmacSha256(fromBase64Url(key), canonical(caller, ts, method, host, target, headers));
    String hPart = headers.isEmpty() ? "" : ";h=" + hNames;
    return "v1;caller=" + caller + ";ts=" + ts + hPart + ";sig=" + toBase64Url(mac);
  }

  public static ParsedHeader parseHeader(String value) {
    if (value == null || value.isEmpty()) return null;
    String[] parts = value.split(";", -1);
    if (!"v1".equals(parts[0])) return null;
    Map<String, String> fields = new HashMap<>();
    for (int i = 1; i < parts.length; i++) {
      String p = parts[i];
      int eq = p.indexOf('=');
      if (eq <= 0) return null;
      String k = p.substring(0, eq);
      if (fields.containsKey(k)) return null;
      if (!"caller".equals(k) && !"ts".equals(k) && !"sig".equals(k) && !"h".equals(k)) return null;
      fields.put(k, p.substring(eq + 1));
    }
    String caller = fields.get("caller");
    String tsStr = fields.get("ts");
    String sigStr = fields.get("sig");
    if (caller == null || !NAME_RE.matcher(caller).matches()
        || tsStr == null || !TS_RE.matcher(tsStr).matches()
        || sigStr == null || !B64URL_RE.matcher(sigStr).matches()) {
      return null;
    }
    List<String> headers = List.of();
    if (fields.containsKey("h")) {
      String[] hs = fields.get("h").split(",", -1);
      List<String> list = new ArrayList<>(hs.length);
      for (String n : hs) {
        if (!HEADER_NAME_RE.matcher(n).matches()) return null;
        list.add(n);
      }
      headers = Collections.unmodifiableList(list);
    }
    try {
      return new ParsedHeader(caller, Long.parseLong(tsStr), headers, fromBase64Url(sigStr));
    } catch (IllegalArgumentException e) {
      return null;
    }
  }

  public static boolean verifySignature(
      String key,
      ParsedHeader parsed,
      String method,
      String host,
      String target,
      List<Map.Entry<String, String>> headers) {
    try {
      byte[] expected = hmacSha256(
          fromBase64Url(key),
          canonical(parsed.caller(), parsed.ts(), method, host, target, headers));
      return MessageDigest.isEqual(expected, parsed.sig());
    } catch (RuntimeException e) {
      return false;
    }
  }

  /** Resolve '.' and '..' (including %2e) segments and drop query/fragment, matching WHATWG URL. */
  public static String routedPath(String target) {
    if (target == null || target.isEmpty()) return "/";
    int hash = target.indexOf('#');
    String s = hash >= 0 ? target.substring(0, hash) : target;
    int q = s.indexOf('?');
    s = q >= 0 ? s.substring(0, q) : s;
    if (s.isEmpty()) return "/";
    if (!s.startsWith("/")) s = "/" + s;
    String[] segs = s.substring(1).split("/", -1);
    Deque<String> out = new ArrayDeque<>();
    for (int i = 0; i < segs.length; i++) {
      String seg = segs[i];
      String low = seg.toLowerCase(Locale.ROOT);
      boolean last = i == segs.length - 1;
      if ("..".equals(low) || "%2e.".equals(low) || ".%2e".equals(low) || "%2e%2e".equals(low)) {
        if (!out.isEmpty()) out.removeLast();
        if (last) out.addLast("");
      } else if (".".equals(low) || "%2e".equals(low)) {
        if (last) out.addLast("");
      } else {
        out.addLast(seg);
      }
    }
    return "/" + String.join("/", out);
  }

  public static boolean isPublic(String path, List<String> publicPaths) {
    for (String p : publicPaths) {
      if (p.endsWith("/*")) {
        if (path.startsWith(p.substring(0, p.length() - 1))) return true;
      } else if (path.equals(p)) {
        return true;
      }
    }
    return false;
  }

  public static Verdict verifyRequest(
      Config cfg,
      String method,
      String host,
      String target,
      Function<String, String> headerFn) {
    String path = routedPath(target);
    if (!PROBE_PATH.equals(path) && isPublic(path, cfg.publicPaths())) {
      return new Verdict("public", null, null);
    }
    String raw = headerFn.apply(HEADER);
    ParsedHeader parsed = parseHeader(raw);
    if (parsed == null) {
      return new Verdict("unsigned", null, raw != null && !raw.isEmpty() ? "malformed signature" : "no signature");
    }
    long now = cfg.nowSeconds().getAsLong();
    if (Math.abs(now - parsed.ts()) > WINDOW_SECONDS) {
      return new Verdict("unsigned", null, "stale signature");
    }
    List<String> keys = cfg.keys().get(parsed.caller());
    if (keys == null || keys.isEmpty()) {
      return new Verdict("unsigned", null, "unknown caller " + parsed.caller());
    }
    List<Map.Entry<String, String>> signedHeaders = new ArrayList<>(parsed.headers().size());
    for (String n : parsed.headers()) {
      String v = headerFn.apply(n);
      signedHeaders.add(Map.entry(n, v == null ? "" : v));
    }
    String normHost = normalizeHost(host);
    for (String key : keys) {
      if (verifySignature(key, parsed, method, normHost, target, signedHeaders)) {
        return new Verdict("signed", parsed.caller(), null);
      }
    }
    return new Verdict("unsigned", null, "bad signature from " + parsed.caller());
  }

  public static Decision decide(
      Config cfg,
      String method,
      String host,
      String target,
      Function<String, String> headerFn) {
    if (cfg.mode() == Mode.OFF) return Decision.pass(null);
    Verdict v = verifyRequest(cfg, method, host, target, headerFn);
    String path = routedPath(target);
    boolean isProbe = PROBE_PATH.equals(path);
    if ("public".equals(v.kind())) return Decision.pass(null);
    if ("signed".equals(v.kind())) {
      return isProbe ? Decision.respond(204, "") : Decision.pass(v.caller());
    }
    if (cfg.mode() == Mode.ENFORCE) return Decision.respond(401, "unauthorized");
    if (isProbe) return Decision.respond(200, "report");
    if (cfg.log() != null) {
      cfg.log().accept(
          "freeweave-mesh: " + v.reason() + ": " + method.toUpperCase(Locale.ROOT) + " " + path + " (report mode, let through)");
    }
    return Decision.pass(null);
  }

  public record ResolvedPeer(String name, URI uri, String key) {}

  public static ResolvedPeer resolvePeer(CallerConfig cfg, URI uri) {
    if (cfg == null || uri == null || uri.getHost() == null) return null;
    String host = uri.getHost().toLowerCase(Locale.ROOT);
    List<String> named = new ArrayList<>();
    for (String n : cfg.peers().keySet()) {
      if (n.toLowerCase(Locale.ROOT).equals(host)) named.add(n);
    }
    String name = named.contains(host) ? host : (named.size() == 1 ? named.get(0) : null);
    if (name != null && !host.contains(".") && uri.getPort() == -1) {
      Peer p = cfg.peers().get(name);
      URI base = URI.create(p.url());
      String path = (uri.getRawPath() == null || uri.getRawPath().isEmpty()) ? "/" : uri.getRawPath();
      String query = uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery();
      String baseOrigin = originString(base);
      return new ResolvedPeer(name, URI.create(baseOrigin + path + query), p.key());
    }
    String reqOrigin = originString(uri);
    for (Peer p : cfg.peers().values()) {
      if (originString(URI.create(p.url())).equals(reqOrigin)) {
        return new ResolvedPeer(p.name(), uri, p.key());
      }
    }
    return null;
  }

  /** Sign a java.net.http.HttpRequest.Builder if uri targets a configured mesh peer. */
  public static URI signRequest(CallerConfig cfg, HttpRequest.Builder builder, String method, URI uri, long nowSeconds) {
    ResolvedPeer peer = resolvePeer(cfg, uri);
    if (peer == null) {
      builder.uri(uri);
      return uri;
    }
    URI targetUri = peer.uri();
    String path = (targetUri.getRawPath() == null || targetUri.getRawPath().isEmpty()) ? "/" : targetUri.getRawPath();
    String target = targetUri.getRawQuery() == null ? path : path + "?" + targetUri.getRawQuery();
    String host = targetUri.getPort() == -1 ? targetUri.getHost() : targetUri.getHost() + ":" + targetUri.getPort();
    String headerVal = signatureHeader(peer.key(), cfg.caller(), nowSeconds, method, host, target, List.of());
    builder.uri(targetUri).setHeader("X-FreeWeave-Mesh", headerVal);
    return targetUri;
  }

  private static String originString(URI uri) {
    String scheme = uri.getScheme() == null ? "http" : uri.getScheme().toLowerCase(Locale.ROOT);
    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
    int port = uri.getPort();
    if (("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443)) port = -1;
    return port == -1 ? scheme + "://" + host : scheme + "://" + host + ":" + port;
  }

  private static byte[] hmacSha256(byte[] key, String data) {
    try {
      Mac mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(key, "HmacSHA256"));
      return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("HmacSHA256 unavailable", e);
    }
  }

  private static Map<String, List<String>> parseKeysJson(String raw) {
    if (raw == null || raw.isEmpty()) return Map.of();
    try {
      Object parsed = MiniJson.parse(raw);
      if (!(parsed instanceof Map<?, ?> map)) return Map.of();
      Map<String, List<String>> out = new HashMap<>();
      for (Map.Entry<?, ?> e : map.entrySet()) {
        if (!(e.getKey() instanceof String caller) || !(e.getValue() instanceof List<?> list)) return Map.of();
        List<String> keys = new ArrayList<>(list.size());
        for (Object item : list) {
          if (!(item instanceof String s)) return Map.of();
          keys.add(s);
        }
        out.put(caller, Collections.unmodifiableList(keys));
      }
      return Collections.unmodifiableMap(out);
    } catch (RuntimeException e) {
      return Map.of();
    }
  }

  private static List<String> parseStringListJson(String raw) {
    if (raw == null || raw.isEmpty()) return List.of();
    try {
      Object parsed = MiniJson.parse(raw);
      if (!(parsed instanceof List<?> list)) return List.of();
      List<String> out = new ArrayList<>(list.size());
      for (Object item : list) {
        if (!(item instanceof String s)) return List.of();
        out.add(s);
      }
      return Collections.unmodifiableList(out);
    } catch (RuntimeException e) {
      return List.of();
    }
  }

  /** Minimal zero-dependency RFC 8259 JSON parser (also used by ConformanceTest). */
  static final class MiniJson {
    private final String src;
    private int pos;

    private MiniJson(String src) {
      this.src = src;
    }

    static Object parse(String text) {
      MiniJson p = new MiniJson(text);
      Object val = p.readValue();
      p.skipWs();
      if (p.pos != p.src.length()) throw new IllegalArgumentException("Trailing JSON content");
      return val;
    }

    private Object readValue() {
      skipWs();
      if (pos >= src.length()) throw new IllegalArgumentException("Unexpected end of JSON");
      char c = src.charAt(pos);
      if (c == '{') return readObject();
      if (c == '[') return readArray();
      if (c == '"') return readString();
      if (c == 't') { expect("true"); return Boolean.TRUE; }
      if (c == 'f') { expect("false"); return Boolean.FALSE; }
      if (c == 'n') { expect("null"); return null; }
      if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
      throw new IllegalArgumentException("Unexpected char: " + c);
    }

    private Map<String, Object> readObject() {
      pos++; // '{'
      Map<String, Object> map = new LinkedHashMap<>();
      skipWs();
      if (peek('}')) { pos++; return map; }
      while (true) {
        skipWs();
        String key = readString();
        skipWs();
        if (!peek(':')) throw new IllegalArgumentException("Expected ':'");
        pos++;
        map.put(key, readValue());
        skipWs();
        if (peek(',')) { pos++; continue; }
        if (peek('}')) { pos++; return map; }
        throw new IllegalArgumentException("Expected ',' or '}'");
      }
    }

    private List<Object> readArray() {
      pos++; // '['
      List<Object> list = new ArrayList<>();
      skipWs();
      if (peek(']')) { pos++; return list; }
      while (true) {
        list.add(readValue());
        skipWs();
        if (peek(',')) { pos++; continue; }
        if (peek(']')) { pos++; return list; }
        throw new IllegalArgumentException("Expected ',' or ']'");
      }
    }

    private String readString() {
      if (!peek('"')) throw new IllegalArgumentException("Expected '\"'");
      pos++;
      StringBuilder sb = new StringBuilder();
      while (pos < src.length()) {
        char c = src.charAt(pos++);
        if (c == '"') return sb.toString();
        if (c == '\\') {
          if (pos >= src.length()) throw new IllegalArgumentException("Unterminated escape");
          char esc = src.charAt(pos++);
          switch (esc) {
            case '"', '\\', '/' -> sb.append(esc);
            case 'b' -> sb.append('\b');
            case 'f' -> sb.append('\f');
            case 'n' -> sb.append('\n');
            case 'r' -> sb.append('\r');
            case 't' -> sb.append('\t');
            case 'u' -> {
              if (pos + 4 > src.length()) throw new IllegalArgumentException("Invalid unicode escape");
              sb.append((char) Integer.parseInt(src.substring(pos, pos + 4), 16));
              pos += 4;
            }
            default -> throw new IllegalArgumentException("Bad escape: \\" + esc);
          }
        } else {
          sb.append(c);
        }
      }
      throw new IllegalArgumentException("Unterminated string");
    }

    private Number readNumber() {
      int start = pos;
      if (peek('-')) pos++;
      while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
      boolean isFloat = false;
      if (peek('.')) {
        isFloat = true;
        pos++;
        while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
      }
      if (peek('e') || peek('E')) {
        isFloat = true;
        pos++;
        if (peek('+') || peek('-')) pos++;
        while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
      }
      String num = src.substring(start, pos);
      return isFloat ? Double.parseDouble(num) : Long.parseLong(num);
    }

    private void expect(String lit) {
      if (!src.startsWith(lit, pos)) throw new IllegalArgumentException("Expected " + lit);
      pos += lit.length();
    }

    private boolean peek(char c) {
      return pos < src.length() && src.charAt(pos) == c;
    }

    private void skipWs() {
      while (pos < src.length()) {
        char c = src.charAt(pos);
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
        else break;
      }
    }
  }
}
