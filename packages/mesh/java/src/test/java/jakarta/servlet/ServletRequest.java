package jakarta.servlet;

public interface ServletRequest {
  Object getAttribute(String name);
  void setAttribute(String name, Object o);
}
