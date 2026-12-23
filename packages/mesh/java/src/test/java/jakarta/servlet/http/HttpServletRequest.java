package jakarta.servlet.http;

import jakarta.servlet.ServletRequest;

public interface HttpServletRequest extends ServletRequest {
  String getMethod();
  String getRequestURI();
  String getQueryString();
  String getHeader(String name);
}
