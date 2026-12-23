package dev.freeweave.mesh;

import jakarta.servlet.Filter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * Jakarta Servlet Filter (Spring Boot 3+) that verifies X-FreeWeave-Mesh v1 signatures
 * once per request before controllers run.
 *
 * Register with Ordered.HIGHEST_PRECEDENCE via FilterRegistrationBean in Spring Boot.
 * Verified caller name is stored on request attribute "freeweaveCaller".
 */
public class FreeWeaveMeshFilter implements Filter {
  public static final String CALLER_ATTRIBUTE = "freeweaveCaller";
  private static final String FILTERED_ATTRIBUTE = FreeWeaveMeshFilter.class.getName() + ".FILTERED";

  private final FreeWeaveMesh.Config config;

  public FreeWeaveMeshFilter() {
    this(FreeWeaveMesh.Config.fromEnv());
  }

  public FreeWeaveMeshFilter(FreeWeaveMesh.Config config) {
    this.config = config;
  }

  @Override
  public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain)
      throws IOException, ServletException {
    if (!(request instanceof HttpServletRequest httpReq) || !(response instanceof HttpServletResponse httpRes)) {
      chain.doFilter(request, response);
      return;
    }
    if (Boolean.TRUE.equals(httpReq.getAttribute(FILTERED_ATTRIBUTE))) {
      chain.doFilter(request, response);
      return;
    }
    httpReq.setAttribute(FILTERED_ATTRIBUTE, Boolean.TRUE);

    String path = httpReq.getRequestURI();
    String query = httpReq.getQueryString();
    String target = (query != null && !query.isEmpty()) ? path + "?" + query : path;
    String host = httpReq.getHeader("Host");
    if (host == null) host = "";

    FreeWeaveMesh.Decision decision =
        FreeWeaveMesh.decide(config, httpReq.getMethod(), host, target, httpReq::getHeader);

    if ("respond".equals(decision.kind())) {
      httpRes.setStatus(decision.status());
      if (decision.body() != null && !decision.body().isEmpty()) {
        httpRes.setContentType("text/plain;charset=UTF-8");
        httpRes.getOutputStream().write(decision.body().getBytes(StandardCharsets.UTF_8));
      }
      return;
    }
    if (decision.caller() != null) {
      httpReq.setAttribute(CALLER_ATTRIBUTE, decision.caller());
    }
    chain.doFilter(request, response);
  }
}
