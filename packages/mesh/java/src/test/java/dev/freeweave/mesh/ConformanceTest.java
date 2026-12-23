package dev.freeweave.mesh;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Conformance test runner for FreeWeaveMesh and FreeWeaveMeshFilter against packages/mesh/spec/mesh-v1.json.
 */
public final class ConformanceTest {
  @SuppressWarnings("unchecked")
  public static void main(String[] args) throws Exception {
    Path specPath = args.length > 0 ? Path.of(args[0]) : Path.of("packages/mesh/spec/mesh-v1.json");
    Map<String, Object> spec = (Map<String, Object>) FreeWeaveMesh.MiniJson.parse(Files.readString(specPath));
    String key = (String) spec.get("key");

    // 1. Signing vectors
    List<Map<String, Object>> cases = (List<Map<String, Object>>) spec.get("cases");
    for (Map<String, Object> c : cases) {
      String name = (String) c.get("name");
      String caller = (String) c.get("caller");
      long ts = ((Number) c.get("ts")).longValue();
      String method = (String) c.get("method");
      String host = (String) c.get("host");
      String target = (String) c.get("target");
      List<List<String>> rawHeaders = (List<List<String>>) c.get("headers");
      List<Map.Entry<String, String>> headers = new ArrayList<>();
      for (List<String> pair : rawHeaders) {
        headers.add(Map.entry(pair.get(0), pair.get(1)));
      }
      assertEq(name + " canonical", (String) c.get("canonical"), FreeWeaveMesh.canonical(caller, ts, method, host, target, headers));
      assertEq(name + " header", (String) c.get("header"), FreeWeaveMesh.signatureHeader(key, caller, ts, method, host, target, headers));
    }

    // 2. Invalid header rejection
    List<String> parseInvalid = (List<String>) spec.get("parseInvalid");
    for (String bad : parseInvalid) {
      if (FreeWeaveMesh.parseHeader(bad) != null) {
        throw new AssertionError("Expected parseHeader to reject: " + bad);
      }
    }

    // 3. Public path normalization
    List<Map<String, Object>> publicCases = (List<Map<String, Object>>) spec.get("publicPathCases");
    for (Map<String, Object> c : publicCases) {
      String name = (String) c.get("name");
      String rp = FreeWeaveMesh.routedPath((String) c.get("target"));
      assertEq(name + " routedPath", (String) c.get("routedPath"), rp);
      List<String> pubPaths = (List<String>) c.get("publicPaths");
      assertEq(name + " public", c.get("public"), FreeWeaveMesh.isPublic(rp, pubPaths));
    }

    // 4. Receiver decisions
    List<Map<String, Object>> verifyCases = (List<Map<String, Object>>) spec.get("verifyCases");
    for (Map<String, Object> c : verifyCases) {
      String name = (String) c.get("name");
      String modeStr = (String) c.get("mode");
      FreeWeaveMesh.Mode mode = switch (modeStr) {
        case "off" -> FreeWeaveMesh.Mode.OFF;
        case "report" -> FreeWeaveMesh.Mode.REPORT;
        default -> FreeWeaveMesh.Mode.ENFORCE;
      };
      Map<String, List<String>> keys = (Map<String, List<String>>) c.get("keys");
      List<String> publicPaths = (List<String>) c.get("publicPaths");
      long now = ((Number) c.get("now")).longValue();
      String hdr = (String) c.get("header");
      FreeWeaveMesh.Config cfg = new FreeWeaveMesh.Config(mode, keys, publicPaths, () -> now, s -> {});
      FreeWeaveMesh.Decision d = FreeWeaveMesh.decide(
          cfg,
          (String) c.get("method"),
          (String) c.get("host"),
          (String) c.get("target"),
          n -> FreeWeaveMesh.HEADER.equalsIgnoreCase(n) ? hdr : null);
      Map<String, Object> exp = (Map<String, Object>) c.get("expected");
      assertEq(name + " kind", exp.get("kind"), d.kind());
      if ("pass".equals(exp.get("kind"))) {
        assertEq(name + " caller", exp.get("caller"), d.caller());
      } else {
        assertEq(name + " status", ((Number) exp.get("status")).intValue(), d.status());
        assertEq(name + " body", exp.get("body"), d.body());
      }
    }

    // 5. Caller signing round-trip
    FreeWeaveMesh.CallerConfig callerCfg = FreeWeaveMesh.CallerConfig.fromEnv(
        Map.of("FREEWEAVE_MESH", "{\"caller\":\"worker\",\"peers\":{\"api\":{\"url\":\"https://api.example\",\"key\":\"" + key + "\"}}}"));
    if (callerCfg == null) throw new AssertionError("CallerConfig.fromEnv returned null");
    HttpRequest.Builder reqBuilder = HttpRequest.newBuilder().GET();
    URI resolved = FreeWeaveMesh.signRequest(callerCfg, reqBuilder, "GET", URI.create("http://api/orders?id=1"), 1765180800L);
    assertEq("resolved URI", "https://api.example/orders?id=1", resolved.toString());
    String signedHeader = reqBuilder.build().headers().firstValue("X-FreeWeave-Mesh").orElse(null);
    FreeWeaveMesh.Config rxCfg = new FreeWeaveMesh.Config(
        FreeWeaveMesh.Mode.ENFORCE, Map.of("worker", List.of(key)), List.of("/health"), () -> 1765180800L, s -> {});
    FreeWeaveMesh.Decision roundTrip = FreeWeaveMesh.decide(
        rxCfg, "GET", "api.example", "/orders?id=1", n -> FreeWeaveMesh.HEADER.equalsIgnoreCase(n) ? signedHeader : null);
    assertEq("round-trip kind", "pass", roundTrip.kind());
    assertEq("round-trip caller", "worker", roundTrip.caller());

    // 6. Servlet filter test (unsigned 401, signed passes with attribute, probe 204)
    FreeWeaveMeshFilter filter = new FreeWeaveMeshFilter(rxCfg);
    AtomicBoolean passed = new AtomicBoolean(false);
    FilterChain chain = (req, res) -> passed.set(true);

    StubResponse res1 = new StubResponse();
    filter.doFilter(new StubRequest("GET", "/orders", "id=1", Map.of("Host", "api.example")), res1, chain);
    assertEq("filter unsigned blocked", false, passed.get());
    assertEq("filter unsigned status", 401, res1.status);
    assertEq("filter unsigned body", "unauthorized", res1.body());

    StubRequest req2 = new StubRequest("GET", "/orders", "id=1", Map.of("Host", "api.example", "X-FreeWeave-Mesh", signedHeader));
    StubResponse res2 = new StubResponse();
    filter.doFilter(req2, res2, chain);
    assertEq("filter signed passed", true, passed.get());
    assertEq("filter caller attr", "worker", req2.getAttribute(FreeWeaveMeshFilter.CALLER_ATTRIBUTE));

    passed.set(false);
    String probeHeader = FreeWeaveMesh.signatureHeader(key, "worker", 1765180800L, "GET", "api.example", "/__freeweave/mesh", List.of());
    StubResponse res3 = new StubResponse();
    filter.doFilter(new StubRequest("GET", "/__freeweave/mesh", null, Map.of("Host", "api.example", "X-FreeWeave-Mesh", probeHeader)), res3, chain);
    assertEq("filter probe does not hit chain", false, passed.get());
    assertEq("filter probe status", 204, res3.status);

    System.out.println("Java mesh conformance OK (" + cases.size() + " signing, " + parseInvalid.size() + " invalid, " + publicCases.size() + " path, " + verifyCases.size() + " verify, filter+caller)");
  }

  private static void assertEq(String label, Object expected, Object actual) {
    if (expected == null ? actual != null : !expected.equals(actual)) {
      throw new AssertionError(label + ": expected <" + expected + "> but got <" + actual + ">");
    }
  }

  private static final class StubRequest implements HttpServletRequest {
    private final String method;
    private final String uri;
    private final String query;
    private final Map<String, String> headers = new HashMap<>();
    private final Map<String, Object> attrs = new HashMap<>();

    StubRequest(String method, String uri, String query, Map<String, String> hdrs) {
      this.method = method;
      this.uri = uri;
      this.query = query;
      for (Map.Entry<String, String> e : hdrs.entrySet()) {
        headers.put(e.getKey().toLowerCase(Locale.ROOT), e.getValue());
      }
    }

    @Override public String getMethod() { return method; }
    @Override public String getRequestURI() { return uri; }
    @Override public String getQueryString() { return query; }
    @Override public String getHeader(String name) { return headers.get(name.toLowerCase(Locale.ROOT)); }
    @Override public Object getAttribute(String name) { return attrs.get(name); }
    @Override public void setAttribute(String name, Object o) { attrs.put(name, o); }
  }

  private static final class StubResponse implements HttpServletResponse {
    int status = 200;
    String contentType;
    final ByteArrayOutputStream out = new ByteArrayOutputStream();

    @Override public void setStatus(int sc) { this.status = sc; }
    @Override public void setContentType(String type) { this.contentType = type; }
    @Override public OutputStream getOutputStream() { return out; }
    String body() { return out.toString(StandardCharsets.UTF_8); }
  }
}
