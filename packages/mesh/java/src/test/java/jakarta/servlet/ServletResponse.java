package jakarta.servlet;

import java.io.IOException;
import java.io.OutputStream;

public interface ServletResponse {
  void setContentType(String type);
  OutputStream getOutputStream() throws IOException;
}
