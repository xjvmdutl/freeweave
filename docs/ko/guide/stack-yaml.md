# stack.yaml

`stack.yaml`은 앱이 무엇으로 이루어졌는지 적습니다. 어느 서비스에 둘지는 적지 않습니다. 그건 planner가 정합니다.

```yaml
project: my-app
usage: personal          # personal | commercial
regionHint: ap-northeast

components:
  web:
    layer: frontend
    dist: ./apps/web/dist
    spa: true
    env:
      VITE_API_URL: ${api.url}
  api:
    layer: backend
    runtime: node-edge
    main: ./apps/api/src/index.ts
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
    expectedSizeMB: 200
  files:
    layer: storage
    expectedSizeGB: 1

policy:
  warnAt: 0.8
  autoRelocate: none
```

## 최상위 필드

| 필드 | 뜻 |
| --- | --- |
| `project` | 리소스 이름에 씁니다: `<project>-<component>` |
| `usage` | `commercial`이면 비상업용 무료 플랜과 약관 미검토 플랜을 뺍니다 |
| `regionHint` | 사용자가 많은 곳. 예: `ap-northeast`, `us-east`, `eu-central` |
| `mesh.mode` | `report`(기본) 또는 `enforce`: internal 백엔드가 서명 없는 호출을 어떻게 다루는지. [내부 연결](./mesh.md) 참고 |
| `policy.warnAt` | `status`·`watch`가 경고하는 한도 비율 (기본 `0.8`) |
| `policy.autoRelocate` | `none`(기본) 또는 `stateless` |
| `policy.weights` | planner 가중치: `headroom`, `latency`, `colocation`, `reliability` |

## 컴포넌트

모든 컴포넌트는 `layer`가 있고, 선택으로 `env`, `pin`(서비스 고정), `expectedUsage`(쿼터 키 → 예상량, 예: `workerRequests: 20000`)를 씁니다.

| 레이어 | 필드 |
| --- | --- |
| `frontend` | `dist`(정적 빌드 폴더), `spa`(모르는 경로에 `index.html`), `proxy`(아래 참고), `domain`(커스텀 도메인, 아래 참고), `framework`(참고용) |
| `backend` | `runtime`(`node-edge`, `node`, `python`, `docker`), `main`(진입 파일: TS·JS, `python`이면 `.py`), `bundle`(기본 `true`: esbuild), `hyperdrive`(기본 `true`), `consumes`(메시지를 받을 queue 컴포넌트, 아래 참고), `durableObjects`(Worker가 export하는 Cloudflare Durable Object 클래스, 아래 참고), `ingress`(기본 `public`, `internal`이면 연결된 컴포넌트만 부를 수 있음), `publicPaths`(`internal`일 때 누구나 부를 수 있는 경로, [내부 연결](./mesh.md) 참고), `schedules`(cron으로 부르는 HTTP 호출, 아래 참고), `domain`(커스텀 도메인, 아래 참고), `expectedStartSeconds`(앱이 시작되는 데 걸리는 시간, `plan`의 콜드 스타트·스케줄 호출 비용 추정용, 기본 10). `docker`일 때: `image`(`nginx:latest`나 `ghcr.io/org/app:1.0` 같은 미리 빌드한 컨테이너 이미지, Cloud Run·Render에서 빌드 없이 바로 배포), 또는 `repo`(서비스가 빌드할 https Git 주소), `branch`, `path`(리포 안 폴더), `dockerfile`(기본 `./Dockerfile`). Cloud Run에서는 `path`가 stack.yaml 옆의 로컬 폴더이고 `repo`는 필요 없음. Render에서 `node`·`python`일 때: `repo`, `branch`, `path`, 그리고 선택으로 `build`·`start`(없으면 `path`의 package.json 스크립트와 lockfile, Python은 requirements.txt·pyproject.toml과 프레임워크로 정함) |
| `database` | `engine`(`postgres`, `mysql`, `sqlite`, `mongodb`, `redis`), `expectedSizeMB` |
| `storage` | `expectedSizeGB` |
| `queue` | `expectedMessagesPerDay`(메시지 하나가 쓰기·읽기·삭제로 큐 operation 약 3개) |
| `observability` | `expectedLogsGBPerMonth`, `expectedTracesGBPerMonth`, `expectedActiveSeries`(아래 참고) |
| `email` | `domain`(선택 발송 도메인, `up`이 SPF·DKIM 레코드 출력), `from`(선택 기본 발송 주소), `expectedEmailsPerDay`, `expectedEmailsPerMonth`(아래 참고) |

## `${컴포넌트.출력}`으로 연결하기

`env` 값에서 다른 컴포넌트의 출력을 참조할 수 있습니다. 예: `${db.url}`, `${api.url}`. 의존 순서대로 배포하고, 배포 직전에
값을 채웁니다. 어떤 출력이 있는지는 [어댑터 페이지](/ko/adapters/)에 있습니다. 비밀 출력(접속 문자열, 비밀번호)은 키체인에서
읽어 비밀값으로 넘깁니다. 프론트엔드의 env는 공개(`/__freeweave/env.json`)라서, 비밀값을 받게 되는 프론트엔드는 거부합니다.

## `queue`로 백그라운드 작업 돌리기

`queue` 컴포넌트는 요청을 붙잡아 둘 필요 없는 일(메일 발송, 웹훅, 이미지 리사이즈)을 넘기는 메시지 큐입니다.
Cloudflare Queues(Workers Free 플랜)와 Upstash QStash(아래)가 제공합니다.

```yaml
api:
  layer: backend
  runtime: node-edge
  main: ./api/src/index.ts
  env:
    JOBS_QUEUE: ${jobs.name}   # 큐를 참조하면 바인딩도 생깁니다: env.JOBS.send({ to, subject })
worker:
  layer: backend
  runtime: node-edge
  main: ./worker/src/index.ts  # export default { async queue(batch, env) { … } }
  consumes: [jobs]
jobs:
  layer: queue
  expectedMessagesPerDay: 1000
```

- `env`에서 큐를 참조한 Worker는 컴포넌트 이름의 바인딩(`jobs` → `env.JOBS`)을 받아 `send()`·`sendBatch()`로 보냅니다.
- `consumes`에 큐를 적은 backend는 그 큐의 consumer로 붙어, `queue()` 핸들러가 메시지를 묶음으로 받습니다. 큐와 같은
  서비스에 배치되고, `relocate`도 다른 곳으로 옮기지 않습니다. Worker 하나가 여러 큐를 소비할 수 있습니다.
- 큐는 DB처럼 상태가 있는 리소스입니다. `up`은 한 번 만들고 재사용하며, 전달 안 된 메시지가 사라지므로 `relocate`로
  옮기지 않습니다.
- 다른 클라우드의 backend도 `${jobs.name}`·`${jobs.id}`를 참조할 수는 있지만 바인딩이 없어, Cloudflare REST API를 직접
  불러야 합니다.

무료 플랜은 메시지를 24시간 보관하고, 모든 큐를 합쳐 하루 10,000 operation까지입니다. 자세한 건
[Cloudflare 페이지](/ko/adapters/cloudflare)에 있습니다.

### URL로 보내는 큐: Upstash QStash

Upstash에서 큐는 [QStash](https://upstash.com/docs/qstash) 큐가 됩니다. QStash는 consumer를 실행하지 않습니다. 메시지마다
HTTPS URL을 지정하면 QStash가 그 URL로 POST하고, 실패하면 다시 시도합니다. 그래서 어느 클라우드의 backend든 메시지를
받을 수 있지만 `consumes`는 쓰지 않습니다(backend가 `consumes`하는 큐는 Upstash에 배치되지 않습니다).

```yaml
api:
  layer: backend
  runtime: node
  env:
    QSTASH_URL: ${jobs.url}
    QSTASH_TOKEN: ${jobs.token}
    QSTASH_CURRENT_SIGNING_KEY: ${jobs.currentSigningKey}   # 전달이 QStash에서 왔는지 검증
    QSTASH_NEXT_SIGNING_KEY: ${jobs.nextSigningKey}
jobs:
  layer: queue
  pin: upstash
  expectedMessagesPerDay: 100
```

`@upstash/qstash`로 `client.queue({ queueName: "<jobs.name>" }).enqueueJSON({ url, body })`처럼 보내거나,
`${jobs.enqueueUrl}<받을 URL>`에 `Authorization: Bearer <token>`으로 POST합니다. 무료 플랜은 하루 1,000번 전달(재시도도
셈), 큐 10개, 메시지당 1 MB까지입니다. `up` 전에 Upstash 콘솔에서 QStash를 한 번 열어 두세요. `token`은 큐 전용이 아니라
계정의 QStash 토큰입니다.

## `durableObjects`로 실시간·방별 상태 다루기

Cloudflare의 Worker는 [Durable Object](https://developers.cloudflare.com/durable-objects/) 클래스를 export할 수
있습니다. 채팅방·게임·문서 하나마다 객체 하나가 생기고, 각자 SQLite 저장소를 가지며, 그 방의 요청과 WebSocket은 모두
그 객체로 갑니다. backend에 클래스를 적습니다:

```yaml
chat:
  layer: backend
  runtime: node-edge
  main: ./chat-relay/src/index.ts   # export default { fetch } 와 export class ChatRoom extends DurableObject
  durableObjects:
    - binding: CHAT_ROOM            # env.CHAT_ROOM.idFromName(tripId) → 그 방의 객체
      className: ChatRoom
  expectedUsage:
    doRequests: 20000               # 하루: 호출, WebSocket 연결, 받은 메시지 ÷ 20
```

- 클래스마다 `env.<binding>`으로 바인딩됩니다. 모듈은 default export 옆에 같은 이름으로 클래스를 export해야 합니다.
- 첫 배포에서 클래스를 SQLite 기반으로 만듭니다(Workers Free 플랜은 이것만 허용). 이후 배포는 새 클래스만 추가합니다.
  `durableObjects`에서 뺀 클래스는 지우지 않고 데이터도 남깁니다. 데이터가 더는 필요 없을 때까지 계속 export하세요.
  `down`은 Worker를 지우면서 그 클래스와 저장된 데이터도 모두 지웁니다.
- Cloudflare에서만 돌아가므로 backend는 Cloudflare에 배치되고, `relocate`·`watch`가 옮기지 않습니다.
- 무료 플랜: 하루 요청 100,000건(받은 WebSocket 메시지는 1/20건, 보내는 메시지는 무료), 하루 duration 13,000 GB-s,
  하루 행 읽기 500만·쓰기 10만, 저장 5 GB. [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
  (`ctx.acceptWebSocket`)를 쓰세요. 소켓이 열려 있어도 한가한 방은 duration이 청구되지 않지만, `ws.accept()`는 소켓이
  열려 있는 내내 청구됩니다. FreeWeave는 아직 Durable Object 사용량을 Cloudflare에서 읽지 않으니, `plan`이 셀 수 있게
  `expectedUsage`(`doRequests`, `doDurationGBs`, `doRowsRead`, `doRowsWritten`, `doStorageGB`)를 적어 주세요.

## `schedules`로 예약 작업 돌리기

0개로 축소되는 백엔드는 프로세스 안의 타이머(Spring `@Scheduled`, node-cron)가 멈춥니다: 요청이 없으면 아무것도 돌지
않습니다. 작업마다 HTTP 엔드포인트를 두고, 서비스가 cron으로 부르게 하세요:

```yaml
api:
  layer: backend
  runtime: docker
  path: ./backend
  schedules:
    - cron: "*/5 * * * *"              # 다섯 필드 Unix cron
      path: /internal/scheduled/tick
      timeZone: Asia/Seoul             # 기본 Etc/UTC
      method: POST                     # 기본 POST, 또는 GET
      headers:
        X-Scheduler-Token: ${env.SCHEDULER_SECRET}
      expectedSeconds: 2               # 호출 한 번이 도는 시간, plan의 추정용 (기본 1)
  expectedStartSeconds: 66             # 앱이 시작되는 데 걸리는 시간 (기본 10)
```

- 엔드포인트도 백엔드의 다른 경로처럼 공개되어 있으니 위처럼 공유 비밀 헤더를 확인하세요. 헤더 값에는 `${env.NAME}`을
  쓸 수 있고(secret으로 전달, 출력 안 함), 다른 컴포넌트의 출력은 쓸 수 없습니다.
- `schedules`가 있는 백엔드는 스케줄러가 있는 서비스에만 배치됩니다. 지금은 [Google Cloud Run](/ko/adapters/cloudrun)
  뿐입니다(Cloud Scheduler: 결제 계정당 무료 작업 3개, 그래서 호출은 최대 3개이고 `plan`은 `scheduledJobs`로 셉니다).
- 재배포 중이면 호출이 두 번 오거나 빠질 수 있으니 작업을 멱등하게 만드세요.
- 호출마다 백엔드가 깨어나고 요청처럼 과금됩니다. `plan`은 cron이 도는 횟수, `expectedSeconds`, 그리고 멈춘 인스턴스를 깨우는
  호출이면 `expectedStartSeconds`로 한 달 비용을 무료 한도 단위(Cloud Run이면 vCPU-초와 GiB-초)로 추정합니다.
  [plan](./commands.md#plan) 참고.

## `observability`로 로그·메트릭·트레이스 모으기

`observability` 컴포넌트는 다른 컴포넌트가 텔레메트리를 보내는 OTLP 엔드포인트입니다. 지금은 Grafana Cloud만 제공합니다
(Free 플랜: active 메트릭 series 10,000개, 한 달에 로그 50 GB·트레이스 50 GB, 14일 보관).

```yaml
api:
  layer: backend
  runtime: node
  main: ./api/src/index.ts
  env:
    OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}
    OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}   # 비밀값: Authorization=Basic …
    OTEL_SERVICE_NAME: api
obs:
  layer: observability
  expectedLogsGBPerMonth: 2
  expectedTracesGBPerMonth: 1
  expectedActiveSeries: 2000
```

- OpenTelemetry SDK는 이 두 변수를 읽습니다. 로그·메트릭·트레이스 모두 엔드포인트 하나로 갑니다.
- `otlpHeaders`는 비밀 출력이라 backend만 받을 수 있습니다. 프론트엔드의 env는 공개되기 때문입니다.
- 스택은 상태가 있는 리소스입니다. `up`은 한 번 만들고(또는 토큰을 한 번 만들고) 재사용하며, 데이터가 옮겨지지 않으므로
  `relocate`로 옮기지 않습니다.
- `expected…` 세 필드는 배치 전에 월 허용량과 비교합니다.

토큰 권한과 `status`가 읽는 값은 [Grafana Cloud 페이지](/ko/adapters/grafana)에 있습니다.

## `email`로 트랜잭션 이메일 보내기

`email` 컴포넌트는 HTTPS 이메일 API(Resend·Brevo)를 준비해 Render 같은 무료 컨테이너 호스트의 아웃바운드 SMTP 포트 차단을 피합니다.

```yaml
mail:
  layer: email
  domain: mail.example.com      # 선택 발송 도메인 (up이 SPF·DKIM·DMARC 레코드를 출력)
  expectedEmailsPerDay: 50
api:
  layer: backend
  runtime: node
  env:
    MAIL_API_KEY: ${mail.apiKey}   # 비밀값: OS 키체인에만 저장
    MAIL_FROM: ${mail.from}
```

- [Resend](/ko/adapters/resend)는 카드 없이 월 3,000통, 일 100통, 인증 도메인 3개까지이며 도메인에 묶인 발송 전용(`sending_access`) 키를 발급합니다.
- [Brevo](/ko/adapters/brevo)는 카드 없이 일 300통(월 상한 없음)이며 HTTPS REST(`https://api.brevo.com/v3/smtp/email`)와 SMTP 릴레이를 지원합니다.
- `domain:`을 적으면 `up`이 도메인을 등록하고 DNS 호스트에 넣을 SPF·DKIM·MX/DMARC 레코드를 출력합니다.
- `apiKey`는 비밀 출력이라 OS 키체인에만 저장되며 백엔드에만 연결할 수 있습니다(프론트엔드의 공개 env에는 불가).

## `proxy`로 한 주소에서 서비스하기

프론트와 백엔드가 서로 다른 클라우드에 있으면 브라우저 입장에서는 사이트가 두 개입니다. 그러면 백엔드가 심는 쿠키는
제3자 쿠키가 되고, Safari(그리고 제3자 쿠키를 끈 Chrome)는 이를 버립니다. 로그인은 되는 것 같은데 다음 요청에서 로그인이
풀려 있는 식입니다. `proxy`를 쓰면 프론트가 특정 경로를 백엔드로 넘겨 주어, 브라우저는 프론트 주소 하나만 보게 됩니다.

```yaml
web:
  layer: frontend
  dist: ./frontend/dist
  proxy:
    /api: ${api.url}   # /api/me → ${api.url}/api/me
```

경로는 그대로, 메서드·헤더·본문·쿠키와 함께 넘기고, 응답(`Set-Cookie` 포함)도 그대로 돌려줍니다. API는 상대 주소
(`fetch("/api/me")`)로 부르면 되고, 백엔드에 프론트용 CORS 설정도 필요 없습니다. Cloudflare는 프론트의 Worker에서,
Vercel은 자동으로 만든 `vercel.json`의 rewrites로, Netlify는 자동으로 만든 `_redirects`로 처리합니다.

이때 백엔드는 `${web.url}`을 참조하면 안 됩니다(순환 참조). 메일 속 링크처럼 프론트 주소가 꼭 필요하면 프론트에 `domain`을
주고 `${web.domainUrl}`을 참조하거나, 주소를 직접 적어 주세요.

## 커스텀 도메인

`domain`을 쓰면 프론트엔드나 백엔드를 내 도메인으로 서비스합니다:

```yaml
web:
  layer: frontend
  dist: ./web/dist
  domain: app.example.com
  env:
    API_BASE_URL: ${api.domainUrl}
    SHARE_BASE_URL: ${web.domainUrl}
api:
  layer: backend
  runtime: node-edge
  main: ./api/src/index.ts
  domain: api.example.com
  env:
    CORS_ORIGINS: ${web.domainUrl},http://localhost:5173
```

- 컴포넌트를 배포한 뒤 `up`은 서비스에 도메인을 연결합니다. `cloudflare`가 등록되어 있고 해당 도메인의 활성 zone과
  `Zone:Read`·`Zone:DNS:Edit` 권한이 있으면 필요한 `CNAME`·`A`·`AAAA`·`TXT`·`MX` 레코드를 DNS-only(`proxied: false`)로
  자동 등록·갱신합니다(`stack.yaml`에 적은 도메인과 검증 레코드만 건드리며, `--no-dns`로 끌 수 있음). `freeweave relocate`
  시에도 드라이런에 DNS 변경 계획을 미리 보여 주고, 검증 `TXT`를 먼저 올린 뒤 대상이 정상 응답하면 라우팅을 전환하며,
  `--rollback` 시 기존 레코드를 복원하고 `--finish` 시 임시 검증 `TXT`를 정리합니다. 그 외에는 DNS 호스팅에 추가할 레코드를
  출력한 다음, 인증서가 발급될 때까지 15초마다 다시 확인합니다. 최대 `--domain-wait`분(기본 10)까지 기다립니다. 그때까지 안 되면 레코드를 추가하고 나중에 `up`을
  다시 실행하세요. 도메인을 다시 확인하고, 바뀌지 않은 것은 다시 배포하지 않습니다.
- 컴포넌트에 `domainUrl` 출력(`https://<domain>`)이 생깁니다. `url`은 서비스가 준 원래 주소(예: `*.workers.dev`) 그대로이고
  계속 동작하니, 다른 컴포넌트가 쓸 쪽을 골라 연결하세요.
- 프론트엔드의 `${web.domainUrl}`은 stack.yaml만 보고 알 수 있어서 프론트 배포를 기다리지 않습니다. 그래서 프론트 주소를 한
  곳에만 적을 수 있습니다: 프론트는 백엔드를(`${api.domainUrl}`), 백엔드는 CORS용으로 프론트를(`${web.domainUrl}`) 참조해도
  순환 참조가 되지 않습니다. `${web.url}`이면 순환이 됩니다. 백엔드의 `domainUrl`은 보통 출력이라, 그걸 참조하는 쪽이
  백엔드 다음에 배포됩니다.
- 도메인을 연결할 수 있는 서비스에만 `domain`이 있는 컴포넌트를 둡니다: Cloudflare(프론트·백엔드. 도메인의 zone이 같은
  Cloudflare 계정에 있어야 하고, DNS 레코드는 Cloudflare가 직접 추가), Vercel(프론트), Render(백엔드). 나머지는 planner가
  "no custom domains"로 제외합니다. DNS 레코드가 그 서비스를 가리키므로 `autoRelocate`로는 옮기지 않습니다. 직접
  `relocate`한 뒤에는 `up`이 새 서비스에 도메인을 연결하고 새 레코드를 출력합니다.
- stack.yaml에서 `domain`을 지워도 서비스에서 연결이 풀리지는 않으니 대시보드에서 풀어 주세요. `down`은 리소스를 지우며,
  Cloudflare에서는 그 전에 도메인 연결을 먼저 풉니다.

## `${env.NAME}`으로 내 비밀값 넘기기

API 키나 JWT 시크릿처럼 사용자만 가진 값은 stack.yaml에 적지 마세요. 대신 `${env.NAME}`을 쓰면 `up`이 실행 환경, OS 키체인
(`freeweave secrets set NAME`), stack.yaml 옆의 `.env` 순서로 `NAME`을 찾아 비밀값으로 넘기고, 각 값이 어디서 왔는지(값은 빼고)
보여 줍니다. `.env`는 git에 올리지 마세요. stack.yaml에 직접 적힌 값이 비밀값처럼 보이면 `up`이 경고합니다.
[시크릿](./secrets.md) 참고. 다른 비밀값처럼,
이 값을 받게 되는 프론트엔드는 거부합니다.

```yaml
api:
  layer: backend
  env:
    JWT_SECRET: ${env.JWT_SECRET}
```

그래서 `env`는 컴포넌트 이름으로 쓸 수 없습니다.

## `environments`와 `--env`로 환경 분리하기

`plan`, `up`, `down`, `status`, `graph`, `relocate`, `mesh`, `secrets`, `dashboard`, `run`, `health`, `logs`,
`backup`, `capacity` 명령에 `--env <이름>`(예: `dev`, `staging`, `prod`)을 주면 한 저장소에서 여러 환경을 격리해 운영할 수 있습니다:

```yaml
project: shop
usage: commercial
components:
  web:
    layer: frontend
    dist: ./web/dist
    domain: app.example.com
  api:
    layer: backend
    runtime: node
    branch: main
    env:
      LOG_LEVEL: info
      STRIPE_KEY: ${env.STRIPE_KEY}

environments:
  staging:
    usage: personal
    components:
      web:
        domain: staging.example.com
      api:
        branch: staging
        env:
          LOG_LEVEL: debug
```

- **상태·리소스 격리**: 기본 이외의 환경은 `.freeweave/state.<env>.json`에 상태를 따로 저장하고, 배포 리소스 이름에
  `<project>-<env>-<component>` 접두사를 붙입니다. `--env`를 생략하거나 `--env default`를 쓰면 기존과 동일하게
  `.freeweave/state.json`과 `<project>-<component>`를 씁니다.
- **1계정 원칙 유지**: 등록된 서비스 계정(`accounts`)과 과금 방지 기록은 `.freeweave/state.json`에 공유됩니다.
  환경이 여러 개여도 서비스당 1계정만 허용되며 `plan --live`는 같은 계정의 실제 무료 한도를 기준으로 계산합니다.
- **환경별 시크릿 + 공유 폴백**: `freeweave secrets set NAME --env staging`은 OS 키체인의 `<project>/staging/NAME`에
  저장하며, 환경에 값이 없으면 프로젝트 공용 `<project>/NAME`(및 `.env.staging` → `.env`)을 이어서 읽습니다.
  `freeweave secrets export --env staging`으로 스테이징 전용 CI 번들을 내보낼 수 있습니다.
- **안전한 `down`**: 지정한 환경의 데이터를 지울 때는 `<project>/<env>`(예: `shop/prod`)를 입력해야 합니다.
  특정 환경에서 상속된 선택 필드를 빼려면 `domain: null`처럼 `null`로 덮어쓰세요.
