# 내부 연결 (mesh)

::: tip Node, Workers, Python, Java 지원
내부 연결은 Node·Express·Hono·Cloudflare Workers(`@freeweave/mesh`), `bundle: true`일 때의 **Worker 자동 래핑**,
**Python**(`packages/mesh/python/`, FastAPI·Flask·Django), **Java / Spring Boot**(`packages/mesh/java/`, Jakarta 서블릿
필터·`HttpClient` 서명), 그리고 **무중단 키 교체**(`freeweave mesh rotate`)를 모두 지원합니다. JS/TS 패키지는
`npm i @freeweave/mesh`로 설치합니다.
:::

무료 티어는 모든 서비스에 공개 주소를 주고, 공급자끼리는 내부망을 나누지 않습니다. FreeWeave가 네트워크를 내부망으로
만들 수는 없지만, 연결을 내부망처럼 동작하게 할 수는 있습니다: **`stack.yaml`에서 백엔드에 연결된 컴포넌트만 그
백엔드를 부를 수 있고**, 이름으로 부릅니다. 요청은 어디서 왔는지가 아니라 누가 보냈는지로 확인합니다(제로 트러스트).

그래프의 연결선이 곧 네트워크 정책이 됩니다. `stack.yaml`에 선이 있으면 부르는 쪽이 키를 받고, 선이 없으면 키도 없습니다.

## 막는 것과 막지 못하는 것

| 위협 | 막나? |
| --- | --- |
| 인터넷의 누군가가 프런트엔드를 건너뛰고 백엔드 공개 주소(`*.onrender.com`, `*.workers.dev`)를 직접 부름 | **막음**: 서명이 없으면 접근 불가 (`enforce`) |
| 프런트엔드가 노출하지 않은 경로를 부름 (`/api`만 프록시하는데 `/admin` 호출) | **막음**: 프록시는 자기 접두사 아래 경로만 서명 |
| 연결되지 않은 컴포넌트가 백엔드를 부름 | **막음**: 그 연결의 키가 없음 |
| 탈취된 컴포넌트가 다른 부르는 쪽을 사칭 | **막음**: 키가 연결마다 다르고, 키는 자기 받는 쪽에서만 통함 |
| 누군가 프런트엔드 프록시를 *통해서* 들어옴 | 못 막음: 그게 정문. 앱 자체의 사용자 인증이 계속 필요 |
| 탈취된 컴포넌트가 자기가 가진 연결을 악용 | 못 막음: 그 키는 정당하게 가진 것 |
| 서명 없는 요청이 무료 한도를 쓰거나 잠든 Render를 깨움 | 못 막음: 거절되기 전에 요청이 이미 서비스에 도착 |
| 데이터베이스 접근 | 그대로: 비밀번호와 TLS (아래 참고) |

mesh는 서비스 신원 확인이지 사용자 인증이 아닙니다. 프록시는 쿠키와 `Authorization`을 그대로 넘기고, 사용자가 누구인지는
여전히 앱이 판단합니다.

## 설정

```yaml
mesh:
  mode: report          # report(기본): 서명 없는 요청도 통과시키고 기록. enforce: 401로 답함

components:
  web:
    layer: frontend
    dist: ./web/dist
    proxy: { "/api": "${api.url}" }   # web → api: 프록시 Worker가 서명
  worker:
    layer: backend
    runtime: node-edge
    main: ./worker/src/index.ts
    env: { API_URL: "${api.url}" }    # worker → api: meshFetch가 서명
  api:
    layer: backend
    runtime: node
    ingress: internal                  # 연결된 컴포넌트만 부를 수 있음 (기본: public)
    publicPaths: ["/health", "/webhooks/*"]
    env: { DATABASE_URL: "${db.url}" }
  db: { layer: database, engine: postgres }
```

- `ingress: internal`은 백엔드에 씁니다. DB, 스토리지, 큐는 각자의 자격 증명으로 접근합니다.
- `publicPaths`는 누구에게나 열립니다: 헬스 체크, 그리고 자체 서명을 가진 외부 웹훅(Stripe, GitHub). 항목은 정확한
  경로이거나, `/*`로 끝나면 접두사입니다. 앱의 라우터가 보는 경로(디코딩하고 `.`과 `..`를 정리한 뒤)와 비교하므로,
  `/health/../admin`은 공개가 아닙니다.
- `mesh.mode`는 스택 전체의 스위치 하나입니다. `report`로 시작해서 로그를 확인한 뒤 `enforce`로 바꿉니다. 바꾸면 받는
  쪽 env가 바뀌므로 다음 `up`이 받는 쪽을 다시 배포합니다.

## 키

**프로젝트마다 마스터 키 하나, 연결마다 거기서 파생한 키 하나.**

- internal 백엔드가 있는 첫 `up`이 무작위 256비트 *마스터 키*를 만들어 OS 키체인(`master:<project>`)에 보관합니다.
  CI로 내보낼 때([시크릿](./secrets.md) 참고)를 빼면 그 컴퓨터를 떠나지 않습니다.
- 연결마다의 키는 저장하지 않고 파생합니다:
  `key = HKDF-SHA256(master, salt = "freeweave-mesh", info = "v1|<project>|<caller>|<callee>|<epoch>")`.
- `epoch`는 1부터 시작하고 `.freeweave/state.json`에 있습니다(비밀이 아님). 연결의 키를 바꾸면 하나 올라갑니다.

연결마다 무작위 키를 저장하지 않고 파생하는 이유:
- CI나 다른 컴퓨터로 옮길 비밀이 연결 수만큼이 아니라 하나뿐입니다.
- 연결을 추가해도 새 비밀이 필요 없고, 같은 `stack.yaml`이면 항상 같은 키가 나옵니다. 그래서 `up`이 실수로 키를
  바꾸거나 이유 없이 다시 배포하는 일이 없습니다.
- 탈취된 서비스는 여전히 자기 연결의 키만 압니다. HKDF는 거꾸로 돌려 마스터 키를 얻을 수 없습니다.

## 주입

모두 비밀 env(Cloudflare에서는 비밀 바인딩)입니다. 출력하지 않고, `state.json`이나 그래프에도 넣지 않습니다.

| 누가 | 받는 것 | 내용 |
| --- | --- | --- |
| 받는 쪽 (`ingress: internal`) | `FREEWEAVE_MESH_KEYS` | `{"web": ["<key>"], "worker": ["<key>"]}`: 키 교체 중 두 개를 담을 수 있게 부르는 쪽마다 목록 |
| | `FREEWEAVE_MESH_MODE` | `report` 또는 `enforce` (일반 값) |
| | `FREEWEAVE_MESH_PUBLIC_PATHS` | `["/health", "/webhooks/*"]` (일반 값) |
| 백엔드인 부르는 쪽 | `FREEWEAVE_MESH` | `{"caller": "worker", "peers": {"api": {"url": "https://api-…", "key": "<key>"}}}` |
| 프런트엔드인 부르는 쪽 | `FREEWEAVE_MESH_PROXY` (프록시 Worker의 비밀 바인딩) | `proxy`가 가리키는 백엔드들의 키 |

연결을 새로 만들면 받는 쪽의 키 목록과 부르는 쪽의 env가 바뀌므로, `up`은 정확히 그 둘만 다시 배포합니다. 배포 순서가
연결을 따르고 `up`은 Render 배포가 live가 될 때까지 기다리므로, 받는 쪽이 먼저 배포됩니다. 그래서 부르는 쪽이 받는
쪽이 아직 모르는 키로 서명하는 일은 없습니다.

mesh를 켜면 internal 연결에 걸린 컴포넌트가 모두 한 번씩 다시 배포됩니다.

## 이름으로 부르기

`meshFetch`는 상대를 컴포넌트 이름으로 찾습니다. 그래서 코드에서 `stack.yaml`의 이름을 내부망처럼 쓸 수 있습니다:

```ts
import { meshFetch } from "@freeweave/mesh";
const res = await meshFetch("http://api/users/42");   // → https://api-xxxx.onrender.com/users/42, 서명됨
```

origin이 상대의 주소와 같은 전체 URL도 서명하므로, `API_URL`을 읽는 기존 코드도 그대로 동작합니다. 그 밖의 주소는 일반
`fetch`처럼 서명 없이 보냅니다.

## 서명 (v1)

부르는 쪽이 헤더 하나를 붙입니다:

```
X-FreeWeave-Mesh: v1;caller=web;ts=1765180800;h=x-freeweave-client-ip;sig=<base64url>
```

`sig`는 연결의 키로 아래 줄들을 `\n`으로 이어 붙인 것을 HMAC-SHA256한 값입니다:

```
v1
<caller>
<ts>                      unix 초
<METHOD>                  대문자
<host>                    소문자, 기본 포트 없이
<path?query>              보낸 그대로, 다시 인코딩하지 않음
<h에 적힌 헤더 값들, 그 순서대로; 없으면 빈 값>
```

- **Host**를 넣어서 서명이 받는 쪽 주소 하나에만 묶입니다.
- **서명된 헤더** 덕분에 받는 쪽이 프록시가 보낸 `X-FreeWeave-Client-IP`를 믿을 수 있고, 실제 클라이언트 IP로 요청 수를
  제한할 수 있습니다. `X-Forwarded-*`는 서명하지 않습니다: 백엔드 앞의 로드밸런서가 값을 덧붙이거나 바꾸면 서명이
  깨지기 때문입니다. 서명되지 않은 전달 헤더는 지금처럼 믿을 수 없습니다.
- **v1은 본문을 서명하지 않습니다.** 전송 중에는 TLS가 지켜 주고, 본문을 서명하려면 스트림을 버퍼에 모아야 해서
  Workers 무료 플랜의 CPU 시간을 씁니다. 위험은 헤더가 새는 경우입니다: 헤더를 본 사람은 창이 닫히기 전까지 같은
  메서드와 경로로 *아무 본문이나* 보낼 수 있습니다. 그래서 창을 짧게(60초) 두고, 헬퍼는 이 헤더를 절대 로그에 남기지
  않으며, 트레이싱도 이 헤더를 기록하면 안 됩니다. 본문 해시(`bh=`, 부르는 쪽이 본문 전체를 가진 경우)는 v2용으로
  자리만 잡아 둡니다.
- **v1에는 nonce가 없습니다.** 재전송 캐시는 Worker isolate 사이나 재시작 뒤에는 동작하지 않습니다. 60초 안에는 가로챈
  요청을 반복할 수 있으니, 반복되면 안 되는 요청은 자체 idempotency 키를 써야 합니다.

저장소에 테스트 벡터(`packages/mesh/spec/mesh-v1.json`)를 두고 모든 헬퍼(Node, Python, Java)를 그것으로 테스트합니다. 그래서 언어가
다른 부르는 쪽과 받는 쪽도 바이트 단위로 일치합니다.

## 확인

받는 쪽 미들웨어는 이 순서로 처리합니다:

1. `FREEWEAVE_MESH_MODE`가 없음 → 꺼짐 (로컬 개발: 앱이 원래대로 동작).
2. 경로가 `publicPaths`에 있음 → 통과.
3. `/__freeweave/mesh` → 앱이 아니라 미들웨어가 직접 답함 (*동작 확인* 참고).
4. 헤더가 없거나, 형식이 틀리거나, 모르는 부르는 쪽이거나, `|now − ts| > 60`이거나, 부르는 쪽 목록의 어떤 키와도
   맞지 않음(상수 시간 비교) → `report`에서는 한 줄(메서드, 쿼리를 뺀 경로, 부르는 쪽, 이유)을 기록하고 통과,
   `enforce`에서는 이유 없이 401.
5. 그 밖에는 통과하고, 앱이 부르는 쪽 이름을 쓸 수 있게 둠 (`req.freeweaveCaller`).

모드가 `enforce`인데 키 목록이 없거나 읽을 수 없으면 모든 요청에 401로 답합니다. 실패하면 닫힙니다.

## 헬퍼 쓰기

### Node · Cloudflare Workers (`@freeweave/mesh`)

번들하는 Cloudflare Worker(`bundle: true`, 기본값)가 내부 수신자이거나 내부 백엔드를 호출하면 `freeweave up`이 진입점을
**자동으로 감쌉니다**. 사용자 코드 실행 전에 `X-FreeWeave-Mesh`를 검증하고, 외부로 나가는 `fetch("http://api/...")`나 상대
URL 호출에 자동으로 서명하며 Cloudflare 서비스 바인딩으로 라우팅합니다. Durable Object 클래스 같은 named export도 그대로
유지됩니다. 직접 처리하려면 `stack.yaml`의 해당 백엔드에 `meshWrap: false`를 지정하세요:

```ts
// 받는 쪽 (Express, Connect, node:http): 본문 파서와 라우트보다 먼저
import { freeweaveMesh } from "@freeweave/mesh";
app.use(freeweaveMesh());                 // req.freeweaveCaller가 확인된 부르는 쪽

// 받는 쪽 (Hono)
import { honoMesh } from "@freeweave/mesh";
app.use(honoMesh());

// 받는 쪽 (Worker — bundle: false 또는 meshWrap: false일 때)
import { withMesh } from "@freeweave/mesh";
export default { fetch: withMesh(async (request, env, ctx) => new Response("ok")) };

// 부르는 쪽 (Node): process.env의 FREEWEAVE_MESH를 읽음
import { meshFetch } from "@freeweave/mesh";
await meshFetch("http://api/users/42");

// 부르는 쪽 (Worker — bundle: false 또는 meshWrap: false일 때): env에 FREEWEAVE_MESH가 있음
import { createMeshFetch } from "@freeweave/mesh";
const res = await createMeshFetch(env)("http://api/users/42");
```

### Python (`packages/mesh/python/`, 외부 의존성 없음)

`pip install ./packages/mesh/python`으로 설치하거나 `freeweave_mesh/` 디렉터리를 복사해 넣습니다(Python 3.9+ 표준 라이브러리만 사용):

```python
# FastAPI / Starlette (ASGI)
from freeweave_mesh import MeshASGIMiddleware
app.add_middleware(MeshASGIMiddleware)

# Flask (WSGI)
from freeweave_mesh import MeshWSGIMiddleware
app.wsgi_app = MeshWSGIMiddleware(app.wsgi_app)

# Django (MIDDLEWARE 첫 항목): "freeweave_mesh.FreeWeaveMeshDjangoMiddleware"

# 부르는 쪽 (urllib, 또는 requests / httpx용 sign_headers)
from freeweave_mesh import mesh_fetch, sign_headers
with mesh_fetch("http://api/users/42") as res:
    data = res.read()
url, headers = sign_headers("POST", "http://api/orders", {"Content-Type": "application/json"})
```

### Java / Spring Boot (`packages/mesh/java/`, 외부 의존성 없음)

`FreeWeaveMesh.java`와 `FreeWeaveMeshFilter.java`를 Spring Boot 3 프로젝트에 복사하고 `FilterRegistrationBean`으로
`Ordered.HIGHEST_PRECEDENCE` 순서에 등록합니다. 검증된 호출자 이름은 `request.getAttribute("freeweaveCaller")`로 읽고,
나가는 `java.net.http.HttpRequest.Builder` 호출은 `FreeWeaveMesh.signRequest(...)`로 서명합니다.

FreeWeave가 넣는 env가 없으면(로컬 실행) 모든 받는 쪽은 요청을 통과시키고, 부르는 쪽 헬퍼는 서명 없이 일반 요청을 보냅니다.

## 누가 서명하고 누가 확인하나

| 위치 | 서명 (부르는 쪽) | 확인 (받는 쪽) |
| --- | --- | --- |
| Cloudflare 프런트엔드 `proxy` | 자동: FreeWeave가 만드는 프록시 Worker. 브라우저가 보낸 `X-FreeWeave-Mesh`는 지우고, `X-FreeWeave-Client-IP`(서명됨)와 `X-Forwarded-For`는 Cloudflare가 아는 클라이언트 IP로 채움 | — |
| Cloudflare Worker → Cloudflare Worker | 자동 (`bundle: true`): 감싼 `fetch`가 서명하고 서비스 바인딩으로 전송(오류 1042 방지) | 자동 (`bundle: true`) 또는 `withMesh()` |
| Cloudflare Worker 백엔드, 그 밖의 대상 | 자동 (`bundle: true`): `up`이 `fetch`·`queue`·`scheduled`를 감쌈 | 자동 (`bundle: true`): `up`이 `fetch` 핸들러를 감쌈 |
| Render / Docker, Node | `@freeweave/mesh`의 `meshFetch()` | Express, Hono, 일반 `Request`용 `freeweaveMesh()` |
| Render / Docker, Python | `freeweave_mesh` (`mesh_fetch`, `sign_headers`) | `freeweave_mesh` (FastAPI/ASGI, Flask/WSGI, Django) |
| Render / Docker, Java | `FreeWeaveMesh.signRequest()` (`HttpClient`) | `FreeWeaveMeshFilter` (Spring Boot / Jakarta 서블릿) |
| Vercel·Netlify 프런트엔드 `proxy` | 불가: 이들의 rewrites는 비밀 헤더를 붙일 수 없음 | — |
| 브라우저 코드 | 절대 불가: 브라우저에 있는 것은 모두 공개 | — |

FreeWeave가 직접 만들거나 번들하는 코드는 서명과 확인을 알아서 합니다. 공급자가 저장소에서 빌드하는 백엔드는 헬퍼가
필요합니다. 무료 티어에는 앞에 둘 사이드카가 없고, 공개 주소를 끌 수도 없기 때문입니다.

## 배포 전 확인

`up`은 아무것도 건드리기 전에 이런 경우 멈춥니다:

- **Vercel**이나 **Netlify** 프런트엔드가 internal 백엔드로 프록시함 (서명할 수 없음);
- **프런트엔드 env**가 internal 백엔드 주소를 참조함: 브라우저가 직접 부르게 되는데 서명할 수 없음. 해결책은 `proxy`
  (한 origin, CORS 불필요);
- `enforce`에서 internal 백엔드를 **아직 헬퍼가 없는 런타임**(예: Java)이 부름.

`report`에서는 이것들이 경고라서, 모두 고치기 전에 mesh를 먼저 켤 수 있습니다. 이때 Vercel이나 Netlify 프런트엔드는
그대로 배포되고 호출은 서명 없이 나갑니다.

## 동작 확인

mesh가 거짓 안심을 주면 안 됩니다: 미들웨어가 없는 `ingress: internal` 백엔드는 여전히 활짝 열려 있습니다. 그래서:

- 받는 쪽을 배포한 뒤 `up`이 `/__freeweave/mesh`를 서명 없이(401, 또는 본문에 `report`를 기대) 그리고 서명해서(204를
  기대) 부릅니다. 404면 미들웨어가 설치되지 않은 것이므로, `up`이 그렇게 알리고 그래프는 그 연결을 보호되지 않음으로
  표시합니다. 잠든 Render 서비스가 제때 답하지 못하면 성공이 아니라 "확인 못 함"으로 알립니다.
  막 만든 Worker는 몇 초 동안 Cloudflare의 404 페이지로 답하므로, `up`은 연결이 열려 있다고 판단하기 전에 5초 간격으로
  최대 여섯 번 다시 묻습니다.
- `freeweave mesh status`는 모든 연결에 같은 확인을 실시간으로 하고, 열려 있거나 거부되는 연결이 있으면 1로 끝납니다.
- `freeweave graph`는 내부 백엔드에 `🔒 internal`, 확인된 연결에 🔒, `report`에 🔓, 열려 있거나 거부되는 연결에 ⚠,
  확인한 적 없는 연결에 ◌를 붙이고, 상단에 확인된 비공개 연결 수를 셉니다. 표시는 `.freeweave/state.json`에 저장된
  마지막 확인 결과에서 옵니다.
- `freeweave doctor`는 아직 `report`인 스택을 알려 줍니다.

## 키 바꾸기

Render 배포는 몇 분 걸려서, 키를 한 번에 바꾸면 그 사이에 401이 납니다. 키 교체는 무중단으로 동작하며, 한 번에 자동 실행(`--apply`)하거나
수동 두 단계로 진행할 수 있습니다:

```sh
# 무중단 자동 키 교체 (이중 키 배포 → 실시간 프로브 검증 → 옛 키 폐기)
freeweave mesh rotate web>api --apply
freeweave mesh rotate --all --apply --yes

# 또는 수동 두 단계:
freeweave mesh rotate web>api          # .freeweave/state.json에 next = epoch + 1 기록
freeweave up                           # 받는 쪽 [new, old], 부르는 쪽 [new] 배포
freeweave mesh rotate web>api --finish # next → current 승격
freeweave up                           # 받는 쪽을 [new]만 남기도록 재배포(옛 키 폐기)

# 진행 중인 교체 취소:
freeweave mesh rotate web>api --rollback [--apply]
```

`--apply` 실행 중 1단계 뒤 `/__freeweave/mesh` 프로브가 실패하면 옛 키를 폐기하기 전에 멈추므로 기존 트래픽이 끊기지 않습니다.
`--env <name>`으로 환경별 키를 독립적으로 교체할 수 있습니다.

## 바뀌지 않는 것

- **데이터베이스.** 부르는 쪽의 나가는 IP가 바뀌어서 IP 허용 목록이 맞지 않습니다. 비밀번호와 TLS가 경계로 남습니다.
- **지연과 egress.** 네트워크는 여전히 인터넷입니다. 그래프의 점선과 planner의 같은 곳 배치 점수는 계속 중요합니다.
- **무료 한도.** 거절된 요청도 이미 서비스에 도착한 것입니다. 이건 Cloudflare 프록시에서 요청 수를 제한해야 하고, 바깥
  트래픽이 모두 프록시를 거쳐야 하게 되면서 그게 가능해집니다.

## 검토한 대안

| 대안 | 쓰지 않은 이유 |
| --- | --- |
| mTLS | 공급자가 자기 엣지에서 TLS를 끝내므로, Render나 Workers 무료 플랜에서 앱이 클라이언트 인증서를 볼 수 없음 |
| WireGuard / Tailscale | 런타임마다 데몬이 필요함. Workers에서는 불가능하고, 무료 컨테이너에서는 무겁고, 계정이 하나 더 필요 |
| 원본 앞에 Cloudflare Tunnel이나 Access | 원본의 `*.onrender.com` 주소가 공개로 남아서 건너뛸 수 있음 |
| Bearer 토큰 (JWT) | 메서드, 경로, 호스트에 묶이지 않음: 샌 토큰은 만료 전까지 모든 경로에서 통함 |
| 받는 쪽마다 키 하나 | 받는 쪽이 부르는 쪽을 구별할 수 없고, 부르는 쪽 하나만 막을 수 없음 |
| 연결마다 무작위 키를 저장 | 모든 연결의 키를 CI와 각 컴퓨터로 복사해야 함 |

## 열린 질문

- Render의 private network가 무료 서비스에도 닿는지 (닿으면 Render → Render도 비공개가 됨).
- Worker 간 서비스 바인딩 호출이 하루 100,000 요청에 포함되는지.
- v2의 본문 서명(`bh=`): 어떤 헬퍼가 스트리밍을 깨지 않고 원본 본문을 읽을 수 있는지.

## 단계

| 단계 | 내용 |
| --- | --- |
| 1 (완료) | `mesh`, `ingress`, `publicPaths`와 배포 전 확인; 마스터 키와 HKDF 파생 키; 주입; Cloudflare 프록시 Worker 서명; Node/Workers용 `@freeweave/mesh`; 테스트 벡터 |
| 2 (완료) | `up` 뒤 확인과 `freeweave mesh status`; 그래프 자물쇠; Worker 백엔드 자동 래핑(`bundle: true`, `meshWrap`); Worker → Worker 서비스 바인딩; 외부 의존성 없는 Python 헬퍼(`freeweave-mesh`) |
| 3 (완료) | 무중단 `freeweave mesh rotate`(두 단계·`--apply`·`--finish`·`--rollback`); 외부 의존성 없는 Java / Spring Boot 필터·서명(`FreeWeaveMesh`); 공용 적합성 테스트 벡터(`packages/mesh/spec/mesh-v1.json`) |

[시크릿](./secrets.md)도 참고하세요. 마스터 키가 거기 있고, mesh 키는 `freeweave secrets list`에 나옵니다.
