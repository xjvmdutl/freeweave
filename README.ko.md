<img src="docs/public/logo.svg" width="72" alt="FreeWeave logo">

# FreeWeave

**내 클라우드 스택, 월 0원.**

FreeWeave는 여러 클라우드의 무료 플랜을 하나의 스택으로 묶고, 서비스별 약관을 코드로 지키는 오픈소스 CLI입니다.
무료 클라우드 여러 곳에 실제 앱을 올립니다. 설정 파일 하나로 여러 클라우드에 배포하고, 그 사이를 비공개로 연결하고,
무료 한도가 바닥나기 전에 사용량을 보여 줍니다.

[![npm](https://img.shields.io/npm/v/freeweave.svg)](https://www.npmjs.com/package/freeweave)
[![CI](https://github.com/xjvmdutl/freeweave/actions/workflows/ci.yml/badge.svg)](https://github.com/xjvmdutl/freeweave/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · 한국어 · **[브라우저 스택 플래너 (설치·계정 불필요)](https://xjvmdutl.github.io/freeweave/ko/planner)** · **[문서](https://xjvmdutl.github.io/freeweave/ko/)**

<p align="center">
  <a href="https://xjvmdutl.github.io/freeweave/ko/planner"><img src="docs/planner.ko.png" width="860" alt="과금 가능 서비스를 제외한 브라우저 플래너: 프론트엔드는 Cloudflare, Docker 백엔드는 Render, Postgres는 Neon, Redis는 Upstash, 관측은 Grafana Cloud에 배치되어 월 0원"></a>
  <br>
  <sub>앱에 필요한 것만 고르면 카드 없이 쓸 수 있는 무료 플랜 조합을 보여 줍니다 ·
  <b><a href="https://xjvmdutl.github.io/freeweave/ko/planner">▶ 브라우저에서 바로 써 보기 (설치·계정 불필요)</a></b></sub>
</p>

## 30초 만에 해 보기

**브라우저에서 바로 (설치·계정 불필요):** **[무료 티어 스택 플래너](https://xjvmdutl.github.io/freeweave/ko/planner)**에서 컴포넌트를 조합하고 무료 한도·콜드 스타트를 비교한 뒤 `stack.yaml`을 바로 내보낼 수 있습니다.

**터미널에서 (계정·키·카드 불필요):** 예제 앱(프론트엔드 + 백엔드 + Postgres)의 배치 결과, 한도 경고, 로컬 대시보드를 가짜 데이터로 체험합니다. 실제로 만들어지는 건 없습니다.

```bash
npx freeweave demo
```

**이미 무료 티어에 올려 둔 서비스가 있다면?** 재생성 없이 읽기 전용으로 찾아 `stack.yaml`에 편입할 수 있습니다.

```bash
npx freeweave adopt --write
```

내 앱으로 처음 시작할 때도 계정 없이:

```bash
mkdir my-app && cd my-app
npx freeweave init --accept-tos   # DB 하나짜리 stack.yaml
npx freeweave plan                # 어디에, 왜
```

무료 계정 하나(Neon API 키, 카드 불필요)로 실제 배포까지:

```bash
npx freeweave keys add neon       # 키 → OS 키체인
npx freeweave up                  # DB 생성
```

이미 있는 저장소에서는 `init`이 코드(프레임워크, Dockerfile, SSR Next.js, Prisma, Drizzle, wrangler, `.env.example`)를 보고 초안을 써 줍니다.

## 필요한 것만

스택은 `init`이 써 준 `project:`, `usage:` 아래에 적은 컴포넌트가 전부입니다. 하나로 시작해서 앱이 커지면 더하면 되고,
`up`은 새로 생긴 것만 만듭니다.

```yaml
components:                 # DB 하나만
  db: { layer: database, engine: postgres }
```

```yaml
components:                 # 정적 사이트 하나
  web: { layer: frontend, dist: ./dist, spa: true }
```

```yaml
components:                 # 클라우드 3곳
  web:
    layer: frontend
    dist: ./web/dist
    proxy:
      /api: ${api.url}      # 브라우저에는 같은 출처
  api:
    layer: backend
    runtime: node
    repo: https://github.com/you/shop
    path: ./api
    ingress: internal       # web만 부를 수 있고, 나머지는 401
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
```

컴포넌트마다 서비스를 고르고, 만들고, 그 사이의 접속 문자열, URL, CORS를 채워 넣습니다.
React + Spring Boot + Postgres 실제 앱을 클라우드 3곳에 올린 예: [아래](#실제-앱을-클라우드-3곳에).

## 왜 FreeWeave인가

무료 플랜은 서비스 하나씩 보면 넉넉합니다. 프론트는 Cloudflare, Postgres는 Neon, 컨테이너는 Render, 대시보드는
Grafana. 그런데 같이 쓰려면 대시보드 다섯 개를 오가며 비밀값을 복사해 붙이고, 백엔드는 누구나 부를 수 있는 채로
두고, 한도는 사이트가 멈춰야 알게 됩니다.

- **여러 클라우드, 설정 하나 — 환경 분리와 기존 리소스 편입까지.** 남은 무료 한도, 리전, 런타임, 약관을 보고 자리를
  정합니다(`usage: commercial`이면 비상업용 플랜은 제외). `--env dev | staging | prod`로 환경을 격리하고,
  `freeweave adopt`로 이미 쓰던 무료 리소스를 그대로 편입하며, `relocate`로 Cloudflare DNS 자동 전환·롤백을 포함해
  다른 서비스로 무중단 이전합니다.
- **클라우드를 넘는 비공개 연결 (`@freeweave/mesh`).** `ingress: internal` 백엔드는 연결된 컴포넌트에만 응답합니다.
  Cloudflare Worker 번들은 검증·서명을 자동 래핑하고, Node·Python(FastAPI/Flask/Django)·Java(Spring Boot) 제로 의존성
  헬퍼와 무중단 키 교체(`freeweave mesh rotate`)를 제공합니다.
- **무료 한도와 운영 가시성.** `status`, `watch --health`, `capacity`, `logs`, `health`, `run`, 암호화 Postgres `backup`,
  `ci init`으로 한도 초과나 유휴 일시정지 전에 먼저 감지합니다.
- **규칙 안에서.** 서비스당 계정 하나, 어댑터마다 약관 검토, 과금 가능 서비스의 과금 방지 장치(spend guard) 확인까지
  코드로 강제합니다([아래](#약관-준수를-코드로-강제합니다)).

FreeWeave는 VPN이나 Tailscale 같은 오버레이 네트워크가 아닙니다. 관리형 무료 서비스들로 앱을 만드는 개발자를 위한
도구입니다. 서비스를 고르고, 배포하고, 연결하고, 한도를 지켜봅니다.

### 서비스 15곳, 레이어 7개

| 레이어 | 배포 대상 |
| --- | --- |
| 프론트엔드 | Cloudflare Workers, Vercel, Netlify |
| 백엔드 | Cloudflare Workers, Render (Docker, Node.js, Python), Google Cloud Run (Docker) |
| 데이터베이스 | Neon, Supabase (Postgres) · TiDB Cloud (MySQL) · Turso, Cloudflare D1 (SQLite) · MongoDB Atlas · Upstash (Redis) |
| 스토리지 | Cloudflare R2, Backblaze B2 |
| 큐 | Cloudflare Queues, Upstash QStash |
| 이메일 | Resend, Brevo |
| 관측 | Grafana Cloud |

Cloudflare, Supabase, Neon, MongoDB Atlas, TiDB Cloud, Turso, Upstash, Grafana Cloud, Resend, Brevo는 실제 사용량을 읽고, Render와
Cloud Run은 추정하며, Vercel·Netlify·Backblaze B2는 사용량 API가 없습니다. 바뀌지 않은 코드는 다시 배포하지 않습니다.
다른 서비스는 [커뮤니티 어댑터](#커뮤니티-어댑터)로.

## 약관 준수를 코드로 강제합니다

FreeWeave는 *서로 다른* 서비스의 무료 플랜을 조합합니다. 한 서비스의 무료 한도를 부풀리지 않습니다.
아래 규칙은 설정으로 끌 수 없습니다.

| 규칙 | 방법 |
| --- | --- |
| 서비스당 계정 1개 | 같은 서비스의 다른 계정 토큰은 `keys add`에서 거부 |
| 같은 서비스 안에서 우회 금지 | 재배치는 항상 *다른* 서비스로만 |
| 상업용 필터 | `usage: commercial`이면 비상업용 무료 플랜 제외 |
| 자동 가입 없음 | 계정은 사용자가 직접 만들고 토큰만 등록 |
| 핑퐁 방지 | 떠난 서비스로 30일 안에 되돌아가지 않음 |
| 우회 의도 조항 | 약관에 한도 회피 금지 조항이 있으면 자동 이전하지 않음 |

각 서비스의 무료 한도와 약관은 공식 문서로 확인했고, 어댑터 코드에 검토일과 출처 링크가 있습니다.
매달 GitHub Actions가 그 페이지들을 다시 읽어서, 한도 숫자나 약관 문구가 바뀌면 `terms-change` 이슈를 엽니다.
**각 서비스 약관을 지킬 책임은 사용자에게 있습니다.**

## 설치

```bash
npm i -g freeweave              # 또는 명령마다 npx freeweave
```

Node 20 이상이 필요합니다. 릴리스는 GitHub Actions에서 npm provenance 서명과 함께 배포됩니다.

소스에서:

```bash
git clone https://github.com/xjvmdutl/freeweave.git && cd freeweave
pnpm install && pnpm build
alias freeweave="node $(pwd)/packages/cli/dist/index.js"

cd examples/cloudflare-edge     # 정적 웹 + Worker + D1 + R2, 전부 Cloudflare 무료 플랜
freeweave init --accept-tos
freeweave keys add cloudflare   # 토큰 입력 → 계정 확인 → OS 키체인에 저장
                                # 어떤 토큰·권한인지 모르면: freeweave keys add <provider> --setup (출력만 함)
freeweave status                # 실시간 무료 한도 사용량
freeweave up                    # 계획과 작업 목록을 보여 주고, 확인 후 배포
freeweave graph --open          # 배포된 스택을 한눈에
```

**내 리포에서는** `freeweave init`이 코드를 읽고 `stack.yaml` 초안을 만듭니다. 프론트엔드(Vite·Next·Astro·SvelteKit·Nuxt),
백엔드(wrangler·Hono는 edge, Express·Fastify·Nest는 Node, FastAPI·Flask·Django는 Python), DB(Prisma·Drizzle·드라이버로 Postgres/MySQL/SQLite), R2·S3 스토리지,
`.env.example`의 env 이름까지 보고, 줄마다 왜 그렇게 판단했는지 주석을 답니다. 그대로는 배포할 수 없는 것(정적 export가 없는 Next.js)은
맨 위에 적어 둡니다. 파일을 쓰지 않고 보기만 하려면 `freeweave detect`, MCP에서는 `freeweave_detect`.

## 할 수 있는 것

| 서비스 | 토큰 확인 | 사용량 추적 | 배포 |
| --- | --- | --- | --- |
| Cloudflare | ✓ | Workers 요청 수, D1, R2, Queues | 정적 프론트(Workers static assets), Worker, D1, R2, Queues |
| Supabase | ✓ | 활성 프로젝트, DB, Storage | Postgres 프로젝트 (IPv4 pooler 주소 연결) |
| Neon | ✓ | 스토리지 | Postgres 프로젝트 |
| MongoDB Atlas | ✓ | 조직의 Free 클러스터 수, 일시정지 여부 | MongoDB Free(M0) 클러스터 (조직당 1개) |
| Render | ✓ | 이번 달 무료 인스턴스 시간 (추정, 사용량 API 없음) | Docker·Node.js·Python 웹 서비스 (Git 리포에서 빌드, 비상업 용도만) |
| Google Cloud Run | ✓ | 이번 달 vCPU·GiB 초, 요청 수, egress (Cloud Monitoring), 빌드 시간, 이미지 저장량, Scheduler 작업 수 (키의 프로젝트 기준, 추정) | 로컬 소스를 Cloud Build로 빌드한 Docker 서비스 (미국 리전만, 인스턴스 최대 1개·유휴 시 0개, `schedules`는 Cloud Scheduler 작업 3개까지) |
| TiDB Cloud | ✓ | 조직의 Starter 인스턴스 수, spending limit 여부 | MySQL 호환 Starter 클러스터 (조직당 무료 5개, TLS 필수) |
| Turso | ✓ | DB 수, 스토리지, 이번 달 읽기·쓰기 행 수 | SQLite DB (비상업 용도만) |
| Upstash | ✓ | DB 수, 스토리지, 이번 달 명령 수·대역폭, QStash 큐 수 | Redis DB (계정당 1개, 일주일 요청이 없으면 삭제될 수 있어 캐시·큐 용도), QStash 큐 (URL로 전달, 하루 1,000번) |
| Grafana Cloud | ✓ | 스택 수, active series, 이번 달 로그·트레이스 수집량, 청구 여부 | OTLP 엔드포인트용 Free 스택과 쓰기 전용 토큰 (조직당 스택 1개) |
| Backblaze B2 | ✓ | 공개 사용량 API 없음 | 비공개 버킷과 그 버킷 전용 애플리케이션 키 (S3 호환, 10 GB 무료, 카드 불필요) |
| Vercel | ✓ | 공개 사용량 API 없음 | 정적 프론트 (production 배포, 비상업 용도만) |
| Netlify | ✓ | 공개 사용량 API 없음 | 정적 프론트 (월 300크레딧, 배포 1회 15크레딧, 소진 시 팀 전체 프로젝트 일시 정지. 2026년 7월 28일 이후 만든 팀은 새 프로젝트가 비공개라 방문자에게 401이 뜨고, `up`이 공개 설정 링크와 함께 경고) |
| Resend | ✓ | 발신 도메인·무료 한도 (월 3,000통, 일 100통) | 트랜잭션 이메일 (발신 전용 API 키는 OS 키체인에만 보관, 도메인 DNS 검증 레코드 연동) |
| Brevo | ✓ | 일일 이메일 발신 한도 (일 300통) | HTTP API 기반 트랜잭션 이메일 연동 |

- 이미 있는 DB와 버킷은 다시 만들지 않고, 코드만 재배포합니다.
- 비밀번호와 접속 정보는 OS 키체인에만 저장하고 `state.json`에는 남기지 않습니다.
- 배치 결정은 결정적인 순수 함수입니다. 같은 입력이면 같은 결과가 나옵니다.

## 배포: `up`

```bash
freeweave up        # 계획과 작업 목록을 보여 주고, 확인 후 배포
```

의존 순서대로 배포하면서 앞 컴포넌트의 출력값(URL, DB 접속 정보)을 다음 컴포넌트의 env에 넣습니다.

- 프론트엔드는 정적 빌드(`dist:`)를 올립니다. `spa: true`면 모르는 경로에 `index.html`을 돌려줍니다.
- 정적 빌드는 실행 중에 env를 읽을 수 없어서, 프론트엔드의 env를 `/__freeweave/env.json`으로 함께 올립니다.
  이 파일은 공개되므로 비밀 값이 섞인 env는 거부합니다.
- Worker에는 같은 Cloudflare의 D1·R2가 컴포넌트 이름으로 바인딩됩니다(`db` → `env.DB`).
- R2는 무료 구간이어도 결제 수단 등록을 요구합니다. 카드 없이 해 보려면 `examples/cloudflare-edge`에서 버킷만 뺀
  `freeweave up -f stack.no-r2.yaml`을 쓰세요(Workers·정적 자산·D1은 카드가 필요 없습니다).
- Neon·Supabase DB는 Cloudflare 커넥션 풀인 Hyperdrive를 거쳐 바인딩됩니다(`pg` → `env.PG.connectionString`). 무료 플랜은 계정당 설정 10개, 하루 10만 쿼리. 배포 토큰에 *Hyperdrive: Edit* 권한이 없으면 `env`의 접속 문자열을 그대로 씁니다. 끄려면 backend에 `hyperdrive: false`. `status`는 설정 개수와 오늘 쿼리 수도 보여 줍니다(읽기 토큰에 *Hyperdrive: Read*).
- `queue` 컴포넌트는 Cloudflare Queue가 됩니다(무료 플랜: 하루 10,000 operation, 메시지 24시간 보관). 큐를 참조한 Worker는 보내기용 바인딩(`jobs` → `env.JOBS.send(…)`)을 받고, `consumes: [jobs]`인 backend는 consumer로 붙습니다(`queue()` 핸들러). 배포 토큰에 *Queues: Edit*, 읽기 토큰에 *Queues: Read*가 필요합니다. [stack.yaml 가이드](docs/ko/guide/stack-yaml.md) 참고.
- `observability` 컴포넌트는 Grafana Cloud Free 스택이 됩니다(active series 10,000개, 한 달 로그·트레이스 각 50 GB). OpenTelemetry SDK에 `OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}`, `OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}`를 주면 됩니다. 토큰은 `ORG_SLUG:glc_…` 형태의 Cloud Access Policy 토큰입니다. [stack.yaml 가이드](docs/ko/guide/stack-yaml.md) 참고.
- `storage` 컴포넌트는 Backblaze B2 버킷이 될 수도 있습니다(10 GB 무료, 결제 수단 불필요). S3 클라이언트에 `AWS_ACCESS_KEY_ID: ${files.accessKeyId}`, `AWS_SECRET_ACCESS_KEY: ${files.secretAccessKey}`, `S3_ENDPOINT: ${files.endpoint}`를 주면 됩니다. 토큰은 `KEY_ID:APPLICATION_KEY`. 버킷에 파일이 남아 있으면 `down`이 지우지 않습니다.
- 키체인을 쓸 수 없거나 토큰이 없으면 아무것도 만들지 않습니다. 실패하면 거기서 멈추고, 앞에서 만든 건 기록합니다.

### 내 비밀값

```bash
freeweave secrets set STRIPE_KEY   # 화면에 안 보이게 입력(또는 --stdin), OS 키체인에 저장
freeweave secrets list             # 이름, 값의 출처, 쓰는 컴포넌트. 값은 보여 주지 않음
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # CI나 다른 컴퓨터용 암호화 묶음
```

`stack.yaml`에서는 `STRIPE_KEY: ${env.STRIPE_KEY}`로 씁니다. `up`은 셸, 키체인, `stack.yaml` 옆의 `.env` 순서로 찾아 비밀값으로
넘기고, `stack.yaml`에 비밀값을 그대로 적으면 경고합니다. `secrets export` / `import`는 토큰, 비밀값, DB 비밀번호, 상태를
모두 다른 컴퓨터로 옮기고, `FREEWEAVE_SECRETS`로 GitHub Actions에서 배포합니다. [자세히](https://xjvmdutl.github.io/freeweave/ko/guide/secrets).

## 실제 앱을 클라우드 3곳에

Tarot Bloom이라는 React + Spring Boot + Postgres 앱입니다. 결제 수단 없는 무료 계정들에 `stack.yaml` 하나로
배포했습니다.

![실제 앱을 FreeWeave graph로 본 모습: 프론트는 Cloudflare, API는 Render, Postgres는 Neon에 있고 DATABASE_URL·ALLOWED_ORIGINS로 연결되며, 서비스별 무료 한도 사용량이 링으로 표시됨](docs/stack-graph.png)

```yaml
project: taro
usage: personal
regionHint: ap-northeast
components:
  web:
    layer: frontend          # Vite 빌드 → Cloudflare Workers 정적 자산
    dist: ./frontend/dist
    spa: true
    proxy:
      /api: ${api.url}       # 주소가 하나라 로그인 쿠키가 1st-party (Safari 대응)
  api:
    layer: backend           # Spring Boot Dockerfile → Render가 Git 저장소에서 빌드
    runtime: docker
    repo: https://github.com/you/app
    path: ./backend
    env:
      DATABASE_URL: ${db.url}          # 비밀값, 키체인에서
      JWT_SECRET: ${env.JWT_SECRET}    # 내 값, .env에서
      JAVA_TOOL_OPTIONS: -XX:MaxRAMPercentage=70 -XX:+UseSerialGC
  db:
    layer: database          # → Neon Postgres
    engine: postgres
```

이 앱을 올리면서 FreeWeave에 생긴 것:

- Docker 백엔드용 **Render 어댑터** (Render는 GitHub 자격 증명으로 읽을 수 있는 저장소만 빌드합니다)
- JWT 시크릿을 git에 안 올리는 **`${env.NAME}`** (여기서는 `.env`, `freeweave secrets set`을 쓰면 키체인)
- **`proxy`**: 사이트(workers.dev)와 API(onrender.com)가 서로 다른 사이트라 Safari가 로그인 쿠키를 버렸습니다
- `up`에서 **바뀌지 않은 코드는 건너뛰기**: 프론트만 다시 빌드해도 전부 다시 배포하지 않습니다
- 알아 둘 한도: Render 무료 인스턴스는 15분 동안 요청이 없으면 잠들고(깨는 데 약 1분), SMTP 포트를 막아서 메일은 HTTP 메일
  API를 써야 합니다

## 클라우드를 넘는 비공개 연결: `ingress: internal`

무료 티어 백엔드는 공개 URL을 받기 때문에, 주소를 아는 누구나 부를 수 있습니다. `ingress: internal`을 붙이면 stack.yaml에서
연결된 컴포넌트만 부를 수 있습니다: 부르는 쪽은 그 연결 하나만을 위해 파생한 키로 요청에 서명하고, 백엔드는 나머지를 401로
거부합니다. `up`은 배포 뒤 모든 연결을 실제로 확인하고, 그래프는 연결마다 자물쇠를 그립니다.

```yaml
api:
  layer: backend
  ingress: internal          # web(proxy)과 caller(env)만 부를 수 있음
```

Cloudflare에서 돌린 모습입니다. `up`이 내부 api로 가는 두 연결을 확인하고, `curl`로 직접 부르면 401, 같은 요청을 web 프록시로
보내면 통과합니다.

<p align="center">
  <img src="docs/mesh-demo.gif" width="860" alt="Cloudflare에서 freeweave up: 내부 api로 가는 두 연결이 확인됨. curl로 직접 부르면 401, 같은 요청을 web 프록시로 보내면 web으로 서명되어 도착. 그래프에 비공개 연결 2/2 확인 표시">
</p>

고화질 영상 (34초):

https://github.com/user-attachments/assets/169ac167-b9a0-4908-ad11-9a2e41db8fc8

`freeweave mesh status`로 언제든 다시 확인할 수 있습니다. Node, Express, Hono, Workers 백엔드는
[`@freeweave/mesh`](https://www.npmjs.com/package/@freeweave/mesh)(`npm i @freeweave/mesh`)로 요청을 검사합니다.

자세한 내용, 한계, 서명 형식: [비공개 연결 (mesh)](https://xjvmdutl.github.io/freeweave/ko/guide/mesh).

## 정리: `down`

```bash
freeweave down                      # up이 만든 것 전부 (의존하는 쪽부터)
freeweave down api                  # 컴포넌트 하나
freeweave down --keep-data          # 코드만 지우고 DB·버킷은 유지
freeweave down --yes --delete-data  # 비대화형, 데이터 포함
```

DB나 버킷을 지울 때는 프로젝트 이름을 직접 입력해야 합니다. R2 버킷은 비어 있어야 지워집니다.

상태 파일(`.freeweave/state.json`)은 폴더마다 하나이고 프로젝트 하나만 기록합니다. 이미 다른 `project`가 배포된 폴더에서는
`up`, `down`, `relocate`가 실행을 거부하므로, 한 스택의 `down`이 다른 스택의 리소스를 지우지 않습니다. `down`은 stack 파일에서
빠진 컴포넌트도 지우기 전에 따로 알려 줍니다.

## 한도 감시: `watch`

```bash
export FREEWEAVE_WEBHOOK_URL=https://discord.com/api/webhooks/...   # Slack 웹훅도 가능
freeweave watch           # 60분마다 (--interval, 최소 5분)
freeweave watch --once    # 한 번만 (cron, GitHub Actions용)
```

사용량을 `.freeweave/usage.jsonl`에 쌓고, `warnAt`을 넘거나, 한도에 닿거나, **초기화 전에 바닥날 추세**면 알립니다.
같은 알림은 6시간 동안 다시 보내지 않습니다. 한도를 넘었거나 곧 넘을 때는 옮길 컴포넌트와 대상을 알려주지만
(`freeweave relocate web --to vercel`), 직접 옮기지는 않습니다. GitHub Actions에서 돌리는 예시는 [README](README.md#stay-under-the-limits-watch)에 있습니다.

`observability` 컴포넌트를 배포했다면 사용량을 Grafana로도 보냅니다(`freeweave_quota_used`, `freeweave_quota_limit`,
`freeweave_quota_ratio`). 끄려면 `--no-metrics`.

## 이전: `relocate`

```bash
freeweave relocate db --to neon      # 계획만 출력(dry run), 아무것도 바꾸지 않음
```

배포된 컴포넌트를 다른 서비스로 옮길 때 단계, 승인 방식, 막히는 이유를 한 번에 보여줍니다. 이전은 항상 사람이
승인하고, 키 없음·상업용 불가·한도 부족(실시간 사용량)·레이어/엔진 미지원·30일 안에 떠난 서비스로 복귀는
거부합니다.

```bash
freeweave relocate web --to vercel --apply   # 새 서비스에 생성 → url 확인 → 이걸 읽는 컴포넌트 재배포
freeweave relocate web --finish              # 원본 삭제, 30일 복귀 금지 시작
freeweave relocate web --rollback            # 원래대로 되돌리고 새 쪽은 삭제
freeweave relocate web --resume              # 실패한 단계부터 이어가기
```

`--finish` 전까지 원본은 건드리지 않고, 단계마다 `.freeweave/state.json`에 저장해서 언제든 이어가거나 되돌릴 수
있습니다. 이전 중에는 `up`과 `down`이 기다립니다.

**Postgres DB**도 옮깁니다. 컴포넌트 이름을 입력해 승인하면 원본을 읽기 전용으로 바꾸고, `pg_dump` → `pg_restore`로
복사한 뒤 테이블별 행 수가 같을 때만 백엔드를 새 DB로 연결합니다. Supabase에서는 `public` 스키마만 옮기고,
`--rollback`하면 원본에 다시 쓸 수 있습니다. PostgreSQL 클라이언트 도구(`brew install libpq`)가 필요합니다.
원본을 읽기 전용으로 못 바꾸면(DB 소유자가 아님) 앱 쓰기를 멈춘 뒤 `--resume --no-freeze`로 이어가세요.

## 한눈에 보기: `graph`

```bash
freeweave graph --live --open      # .freeweave/graph.html 대시보드
freeweave graph --format mermaid   # README나 이슈에 붙이면 GitHub가 그려 줌
```

서비스마다 둥근 클러스터로 묶고, 컴포넌트는 상태 링이 있는 원형 노드(실행 중·예정·배치 불가)로,
무료 한도는 도넛 게이지로, 컴포넌트 간 연결은 env 키 이름이 붙은 선으로 보여 줍니다.
서비스를 넘나드는 연결은 주황 점선으로 강조합니다(지연·egress 비용).

![FreeWeave graph](docs/graph.png)

## 페이지에서 고치고 배포하기: `dashboard`

```bash
freeweave dashboard                # http://127.0.0.1:8081/?token=… (실행할 때마다 새 토큰)
```

같은 그림 위에서 일하는 로컬 페이지입니다. 데이터베이스·큐·스토리지·백엔드·프론트엔드를 추가하고, 블록을 다른 블록 위로
끌어 연결하고(`DATABASE_URL: ${db.url}`, 프론트엔드의 `/api` 프록시, 큐 소비자), 설정과 env를 고치고, `plan`이 각 블록을
어디에 왜 놓는지와 무료 한도 사용량을 보고, `up`으로 배포하며 로그를 봅니다. 페이지는 `stack.yaml`을 읽고 쓰므로(모든 수정은
같은 스키마로 검사, 주석 유지) CLI와 페이지가 어긋나지 않습니다. 127.0.0.1에서만 듣고, 모든 요청에 출력된 토큰이 필요하며,
시크릿은 다시 보내지 않습니다. 입력한 값은 키체인으로 갑니다. 자세히: [대시보드](https://xjvmdutl.github.io/freeweave/ko/guide/dashboard).

## 커뮤니티 어댑터

```bash
npm install -D freeweave-adapter-example
freeweave adapters        # source 열에 어디서 온 어댑터인지 표시
```

프로젝트 `package.json`에 직접 넣은 `freeweave-adapter-*`(또는 `@scope/freeweave-adapter-*`) 패키지만 불러옵니다.
어댑터는 토큰을 쓰기 때문에 `node_modules`의 다른 패키지는 보지 않습니다. 약관 검토일(`meta.tos.reviewedAt`)이 없는 어댑터는
선언과 상관없이 비상업용·수동 이전 전용으로 취급하고, 불러오지 못하거나 내장 어댑터와 id가 겹치면 이유를 알려 주고 건너뜁니다.

## Claude Code에서 쓰기: `mcp`

```bash
claude mcp add freeweave -- npx -y freeweave mcp
```

`freeweave_detect`, `freeweave_keys_setup`, `freeweave_status`, `freeweave_plan`, `freeweave_up`, `freeweave_logs`, `freeweave_health`, `freeweave_graph`, `freeweave_relocate`, `freeweave_down`, `freeweave_doctor` 도구를 stdio로 제공합니다(실행한 디렉터리 기준).
토큰은 평소처럼 키체인에서 읽고 도구에는 넘기지 않습니다. `freeweave_up`은 `confirm: true`로 다시 호출하기 전까지 미리보기만 보여 줍니다.

## 로드맵

`v0.10.0`까지 완료된 내용 (전체 [변경 기록](CHANGELOG.md)):

- 서비스 15곳 · 레이어 7개 지원 (Resend · Brevo `email` 레이어 포함)
- `--env dev | staging | prod` 환경 분리 및 `stack.yaml` 오버라이드
- Cloudflare DNS 자동 관리 및 무중단 커스텀 도메인 `relocate` 전환·롤백
- 기존 리소스 편입(`adopt`), 암호화 Postgres `backup`, `ci init`, `run`, `logs`, `health`, `capacity`, `watch --health`
- 브라우저 전용 [무료 티어 스택 플래너](https://xjvmdutl.github.io/freeweave/ko/planner)
- 비공개 연결(`@freeweave/mesh` 0.2.0): Cloudflare Worker 자동 래핑, 무중단 `freeweave mesh rotate`, 외부 의존성 없는 Python·Java/Spring Boot 헬퍼

추가로 원하는 무료 클라우드 어댑터나 기능이 있다면 이슈나 PR로 제안해 주세요!

## 기여하기

[CONTRIBUTING.md](CONTRIBUTING.md)를 참고해 주세요. 지금 가장 도움이 되는 기여는 새 서비스 어댑터와
각 서비스의 무료 한도·약관 검증입니다. 보안 취약점은 [SECURITY.md](SECURITY.md)를 봐 주세요.

## 라이선스

MIT
