# `FreeWeaveMesh` (Java / Spring Boot)

Zero-dependency Java 17+ implementation of FreeWeave private wiring (`X-FreeWeave-Mesh` v1), verified against `packages/mesh/spec/mesh-v1.json`.

## Copy into your Spring Boot project

Copy `FreeWeaveMesh.java` and `FreeWeaveMeshFilter.java` into your project (e.g. under `src/main/java/dev/freeweave/mesh/`). No extra Maven or Gradle dependencies are required beyond Spring Boot's built-in `jakarta.servlet-api`.

## Spring Boot 3 registration

Register `FreeWeaveMeshFilter` at highest precedence so it runs before Spring Security, body readers, and controllers:

```java
import dev.freeweave.mesh.FreeWeaveMeshFilter;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;

@Configuration
public class MeshConfig {
  @Bean
  public FilterRegistrationBean<FreeWeaveMeshFilter> freeweaveMeshFilter() {
    FilterRegistrationBean<FreeWeaveMeshFilter> reg = new FilterRegistrationBean<>();
    reg.setFilter(new FreeWeaveMeshFilter());
    reg.addUrlPatterns("/*");
    reg.setOrder(Ordered.HIGHEST_PRECEDENCE);
    return reg;
  }
}
```

In controllers, read the verified caller with:

```java
String caller = (String) request.getAttribute(FreeWeaveMeshFilter.CALLER_ATTRIBUTE);
```

When `FREEWEAVE_MESH_MODE` is unset (local development), the filter passes every request through unchanged.

## Outgoing caller signing (`java.net.http.HttpClient`)

```java
var caller = FreeWeaveMesh.CallerConfig.fromEnv();
var builder = HttpRequest.newBuilder().GET();
FreeWeaveMesh.signRequest(caller, builder, "GET", URI.create("http://api/users/42"), Instant.now().getEpochSecond());
HttpResponse<String> res = HttpClient.newHttpClient().send(builder.build(), HttpResponse.BodyHandlers.ofString());
```

## Running the conformance tests

```bash
javac -d /tmp/fw-mesh-java \
  packages/mesh/java/src/test/java/jakarta/servlet/*.java \
  packages/mesh/java/src/test/java/jakarta/servlet/http/*.java \
  packages/mesh/java/src/main/java/dev/freeweave/mesh/*.java \
  packages/mesh/java/src/test/java/dev/freeweave/mesh/ConformanceTest.java
java -cp /tmp/fw-mesh-java dev.freeweave.mesh.ConformanceTest packages/mesh/spec/mesh-v1.json
```
