# 명령어

| 명령 | 하는 일 |
| --- | --- |
| `demo [--port 8081] [--no-open] [--no-dashboard]` | 계정·키 없이 체험: 예제 앱의 배치 결과, 사용량, 대시보드를 가짜 데이터로 보여 줌. 아무것도 만들지 않고 외부로 나가는 요청도 없음 |
| `init [--accept-tos]` | 약관 안내 동의, `stack.yaml` 작성 (가능하면 리포에서 초안) |
| `detect [dir] [--write]` | 리포를 읽고 `stack.yaml` 초안 출력 |
| `adopt [--providers a,b] [--select 1=db,…] [--write] [-f file] [--project <name>]` | 등록한 계정에 이미 있는 리소스를 나열하고, 고른 것을 다시 만들지 않고 FreeWeave 관리로 편입. 서비스에는 읽기만 함 |
| `adapters` | 어댑터 목록, 출처, 약관 판정 |
| `keys add <provider> [--account <id>] [--token-stdin \| --keychain]` | 토큰 확인 후 키체인에 저장. `--keychain`은 다른 프로젝트에서 이미 저장한 토큰을 이 프로젝트에 등록 |
| `keys add <provider> --setup [--project <id>] [--keyless]` | 알맞은 권한으로 토큰 만드는 법 출력: 단계, Cloud Run은 `gcloud` 스크립트 하나. 출력만 함 |
| `keys remove <provider>` / `keys list` | 서비스 삭제 / 등록 목록 |
| `secrets set <NAME> [--stdin]` | `${env.NAME}` 값을 OS 키체인에 저장 (보이지 않는 입력이나 stdin, 인자로는 절대 안 받음) |
| `secrets list` / `secrets rm <NAME>` | 이름, 값의 출처, 쓰는 컴포넌트 (값은 안 보여 줌) / 하나 삭제 |
| `secrets export [-o file] [--no-tokens]` / `secrets import [file]` | 프로젝트의 토큰, 시크릿, 배포 결과, 마스터 키, 상태를 패스프레이즈로 암호화한 묶음 하나로, 다른 컴퓨터나 CI(`FREEWEAVE_SECRETS`)용 |
| `status [--warn-at 0.8]` | 서비스별 실시간 사용량과, 배포한 리소스가 아직 있는지 |
| `plan [-f file] [--providers a,b] [--live] [-v]` | 컴포넌트마다 어디로 가는지와 이유, 무료 플랜이 동작에 주는 영향(콜드 스타트, CPU 제한, 스케줄 호출 비용). 등록한 계정이 없으면 모든 서비스를 대상으로 미리 보여 줌. `--live`는 키 권한도 확인 |
| `up [-f file] [--offline] [--force] [--recreate <component>] [--domain-wait <min>] [--allow-unguarded <provider>] [--yes]` | 만들고 연결. 먼저 물어봄 |
| `guard [provider …]` | 과금할 수 있는 서비스마다 [과금 방지 장치](./spend-guards.md)가 있는지. 하나라도 없으면 1로 끝남 |
| `guard setup <provider> [--yes]` | 서비스 API로 만들 수 있는 장치를 만들고(Cloud Run: 예산 + Pub/Sub 토픽, Cloudflare를 등록했으면 킬 스위치까지) 나머지 단계를 출력 |
| `guard confirm <provider>` | FreeWeave가 확인할 수 없는 장치(B2 Caps & Alerts)를 직접 만들었다고 기록 |
| `down [component …] [--keep-data] [--include-adopted] [--yes [--delete-data]]` | `up`이 만든 것 삭제. 편입(adopt)한 리소스는 `--include-adopted`일 때만 |
| `run [-f file] [-c <component> \| --all-outputs] -- <command> [args…]` | 스택의 배포 결과와 키체인 시크릿을 환경변수로 주입해 로컬 명령(DB 마이그레이션, 개발 서버 등) 실행 |
| `mesh status [-f file] [--env <name>]` | 내부 백엔드로 가는 연결을 실시간으로 확인. 열려 있거나 거부되면 1로 끝남 |
| `mesh rotate <edge \| --all> [--apply] [--finish \| --rollback] [--env <name>]` | 무중단 mesh 키 교체 (기본 2단계 스테이징, 또는 `--apply`로 이중 키 배포·프로브 검증·옛 키 폐기 자동 실행) |
| `graph [--live] [--open] [--format html\|mermaid] [-o file]` | 서비스별 클러스터와 연결을 한눈에 |
| `dashboard [--port 8081] [-f file]` | `stack.yaml`의 컴포넌트를 추가·연결·수정하고, 배치와 사용량을 보고, `up`을 실행하는 로컬 페이지(127.0.0.1 전용) |
| `watch [--once] [--interval <min>] [--webhook <url>] [--no-metrics]` | 사용량 기록, 소진 예측, 알림, 무료 한도 대비 컴퓨팅 시간(Cloud Run vCPU-s / GiB-s) 표시 |
| `relocate <component> --to <provider> [--apply]` | 다른 서비스로 옮길 계획 또는 시작 |
| `relocate <component> --resume \| --rollback \| --finish` | 이어서 하기, 되돌리기, 마무리 |
| `doctor` | 오래된 약관 검토, 확인 안 된 한도, 없는 과금 방지 장치 |
| `mcp` | Claude Code 등 MCP 클라이언트에 도구 제공 |

## keys add --setup

서비스에서 무엇을 어떤 범위로 만들지와 `keys add` 명령을 출력합니다. 아무것도 실행하지 않고 `init`도 필요 없습니다.
Cloudflare, Backblaze B2, TiDB Cloud는 콘솔 페이지, 권한이나 역할, 붙여 넣을 값을 알려 줍니다. Google Cloud Run은 bash
스크립트 하나를 출력합니다(단계는 주석이라 `> setup.sh`로 저장하면 됨). 스크립트는 API를 켜고, `freeweave-deployer`와
`freeweave-runtime`을 만들고, 어댑터가 부르는 API에 필요한 역할만 주고, 키를 만듭니다. 조직이 키를 막았거나 `--keyless`면
가장(impersonation)을 설정합니다([키 없이 Google Cloud Run 쓰기](./getting-started#키-없이-google-cloud-run-쓰기)).
`--project`로 프로젝트를 채우고, 없으면 스크립트가 `gcloud config get-value project`나 `PROJECT=<id>`를 씁니다. 나머지
어댑터는 어댑터 페이지를 알려 줍니다.

## 권한 사전 검사

`plan --live`와 `up`(`--offline`이 아니면)은 아무것도 만들기 전에, 등록한 키가 스택에 필요한 일을 할 수 있는지 서비스에
읽기 전용으로 물어봅니다. 빠진 권한마다 줘야 할 정확한 역할과, 전부 주는 명령을 보여 줍니다. 명령은 FreeWeave가 실행하지
않습니다. 배포에 필요한 권한이 빠지면 `up`은 멈추고, 사용량 읽기 권한만 빠졌거나(`status`가 일부를 못 읽음) 검사 자체를
할 수 없으면 계속합니다. Cloud Run은 프로젝트와 두 서비스 계정에 `testIamPermissions`를 부르고, 켜진 API도 확인합니다.
Cloud Scheduler 쓰기 권한은 `schedules`가 있는 백엔드가 있을 때만 확인합니다. 검사는 CLI에 있어서 planner는 오프라인이고
결정적인 채로 남습니다.

## detect

`package.json`(2단계 아래까지), wrangler 설정, `next.config`, Prisma·Drizzle 설정, `.env.example`을 읽고 컴포넌트 초안을 만듭니다.
정적 프론트엔드(Vite, Next.js static export, Astro, SvelteKit, Nuxt, CRA), edge 또는 Node 백엔드와 진입 파일, Postgres 또는 SQLite,
R2·S3 스토리지를 알아봅니다. env 이름은 `.env.example`에서 가져와서 코드가 이미 읽는 이름을 씁니다. 정적 배포로는 안 되는 것
(`output: "export"`가 없는 Next.js)은 맨 위에 `NOTE`로 적습니다.

## adopt

이미 무료 플랜에서 돌아가는 스택을 위한 명령입니다. `adopt`는 등록한 각 서비스에 읽기 전용으로 계정에 무엇이 있는지
묻고(Cloudflare Workers·D1·R2·큐, Neon·Supabase 프로젝트, Render 웹 서비스, Cloud Run 서비스, Vercel 프로젝트,
Netlify 사이트) 번호 붙은 목록을 보여 줍니다. 서비스에서 아무것도 만들거나 바꾸거나 지우지 않습니다.

```sh
freeweave adopt                                  # 목록만
freeweave adopt --select 1=db,3=api              # 미리 보기: stack.yaml과 state에 무엇이 들어갈지
freeweave adopt --select 1=db,3=api --write      # 기록
freeweave adopt --write                          # 터미널에서: 무엇을, 어떤 이름으로 할지 물음
```

고르는 값은 목록 번호나 `provider:resourceId`이고, `=component`로 이름을 붙입니다(없으면 리소스 이름에서
`<project>-` 접두어를 뺀 이름). `--write`를 주면 각각이 `stack.yaml`에 그 서비스로 고정(`pin`)된 컴포넌트가 되고
(파일의 주석은 유지, `stack.yaml`이 없으면 `--project`나 디렉터리 이름으로 새로 만듦), `.freeweave/state.json`에
`adopted`로 표시된 기록이 됩니다. 이후 `status`, `watch`, `graph`, `dashboard`, 과금 방지 점검이 모두 적용됩니다.

DB 연결 문자열처럼 서비스가 만든 뒤에는 돌려주지 않는 값은 숨김 입력으로 받아 `up`과 똑같이 OS 키체인에만
보관합니다. 터미널이 아니면 나중에 터미널에서 `adopt`를 다시 실행하면 됩니다. 규칙은 `up`과 같습니다: 서비스당
계정 하나, 이 디렉터리의 state는 이 프로젝트 것, `usage: commercial`이면 비상업 무료 플랜 거부. 유료 플랜이나 무료
리전 밖의 리소스는 목록에 표시됩니다.

`up`은 편입한 백엔드·프런트엔드를 다시 배포하지 않고(코드는 다른 곳에서 빌드되므로), `down`은 `--include-adopted`를
주지 않으면 편입한 리소스를 건드리지 않습니다. 주면 데이터와 같이 프로젝트 이름을 입력해야 지워집니다.

## plan

`plan`은 배치 표 아래에, 무료 플랜이 실행 중인 컴포넌트에 주는 영향을 컴포넌트마다 적습니다. 어댑터가 meta에 선언한 사실
(`freeTier`)과 `stack.yaml`만으로 계산합니다. 아무것도 호출하지 않으므로 언제 돌려도 같은 답이 나옵니다.

```text
Free-tier side effects
  api on cloudrun
    ~ scales to zero: after about 15 min without requests it stops, and the next request waits for a cold start, the app's own start time included (~66 s, expectedStartSeconds).
    ~ CPU is only allocated while a request is served: startup runners (CommandLineRunner, init scripts), background threads and in-process schedulers (@Scheduled, node-cron) crawl or stop between requests, so a readiness check that waits on them can stay down while liveness is up.
    ~ schedules wake it about 8,760 times a month: ≈ 8,760 vCPU-s (4.9% of the 180,000 free) and 8,760 GiB-s (2.4% of the 360,000 free), before any real traffic; calls come within 15 min of each other, so it stays warm.
  db on neon
    ~ scales to zero: after about 5 min without connections it stops, and the next connection waits while it wakes, so keep connect timeouts and retries generous.
  Assumed: a scheduled call runs 1 s (set schedules[].expectedSeconds); Google Cloud Run instance: 1 vCPU, 1 GiB, billed only while starting or serving; cron runs counted over a year in UTC, averaged to a month of 30.4 days.
```

지금은 Cloud Run(약 15분 유휴 후 종료, 요청 중에만 CPU), Render(15분 후 중지, 깨어나는 데 약 1분), Neon(5분 후 일시 중지),
MongoDB Atlas(30일 동안 연결이 없으면 일시 정지)를 다룹니다. 스케줄 호출 비용은 `schedules`의 cron이 1년 동안 몇 번 도는지 세어,
호출 한 번의 실행 시간과 인스턴스 크기를 곱한 값입니다. 직전 호출 뒤 유휴 시간보다 늦게 오는 호출은 앱 시작 시간까지 냅니다.
스케줄의 `expectedSeconds`와 백엔드의 `expectedStartSeconds`로 실제 값을 줄 수 있고([stack.yaml](./stack-yaml.md)), 기본값에
기댄 숫자는 모두 "Assumed"에 적습니다. 이 경고는 배치를 바꾸지 않습니다.

## up

실시간 사용량으로 계획하고(`--offline`이 아니면), 만들거나 다시 배포할 것을 보여 주고, 토큰, 키 권한([사전 검사](#권한-사전-검사)),
키체인을 확인한 뒤 물어봅니다.
처음 실패한 곳에서 멈추고, 그 전에 배포한 것은 기록해 두어 다음 실행이 이어서 합니다. 계획상 다른 곳으로 가야 하는
컴포넌트는 다시 만들지 않습니다. 그럴 땐 `relocate`를 씁니다.

지난 `up` 이후 바뀐 게 없는 코드는 다시 배포하지 않습니다. 설정, 연결된 값이 채워진 env, 연결된 컴포넌트, 배포할 때 읽은
파일이 모두 같으면 건너뜁니다. `--force`를 주면 그래도 다시 배포합니다. Git 저장소(`repo`)에서 빌드하는 백엔드는 소스가
원격에서 바뀔 수 있어서 항상 다시 배포합니다.

계획하기 전에 `up`은 배포한 리소스가 아직 있는지 서비스에 물어봅니다(지금은 Cloudflare, Neon, Render. `--offline`이면
건너뜀). 서비스에서 지워진 코드는 다시 배포합니다. 지워진 DB·버킷·큐는 새로 만들면 비어 있으므로, 아무것도 건드리지 않고
멈춥니다. 서비스에서 복구할 수 있으면 복구하고, 데이터를 잃어도 되면 `--recreate <component>`로 새로 만드세요. 배포했던
계정에서 "없음"이라고 분명히 답할 때만 지워진 것으로 봅니다. 권한 부족이나 네트워크 오류는 지워진 것으로 보지 않습니다.
`--recreate`는 아직 있거나 확인할 수 없는 리소스에는 동작하지 않습니다.

배포가 끝나면 `up`은 컴포넌트의 [`domain`](./stack-yaml.md#커스텀-도메인)을 연결합니다. `cloudflare`가 등록되어 있고 해당
도메인의 활성 zone을 관리하며 토큰에 `Zone:Read`·`Zone:DNS:Edit` 권한이 있으면 `CNAME`·`A`·`AAAA`·`TXT`·`MX` 레코드를
자동으로 DNS-only(`proxied: false`)로 등록·갱신합니다(`--no-dns`를 주거나 권한·zone이 없으면 기존처럼 수동 레코드를 출력).
이후 인증서가 발급될 때까지 15초마다 다시 확인하며, 최대 `--domain-wait`분(기본 10, `0`이면 한 번만 확인)까지 기다립니다.
아직 대기 중인 도메인은 오류가 아닙니다. 나중에 `up`을 다시 실행하면 확인하며, 바뀌지 않은 것은 다시 배포하지 않습니다.
서비스가 도메인 연결을 거부하면 `up`은 1로 끝납니다.

과금할 수 있는 서비스(Cloud Run, B2)에는 [과금 방지 장치](./spend-guards.md)가 있거나 `guard confirm`으로 확인하기 전까지 아무것도
배포하지 않습니다. `--offline`에서도 확인합니다. `--allow-unguarded <provider>`를 주면 그래도 배포합니다.

## down

의존하는 쪽부터 지웁니다. DB·버킷·큐·observability 스택·이메일 프로바이더는 프로젝트 이름(`--env <이름>`을 썼으면
`<project>/<env>`)을 입력하거나 `--yes --delete-data`가 필요합니다. `--keep-data`는 코드만 지웁니다.
R2 버킷은 비어 있어야 지워집니다. `adopt`로 편입한 리소스는 `--include-adopted`를 줘야 지워지고, 원본이므로 그때도
프로젝트 이름을 입력해야 합니다.

서비스에서 이미 지워진 리소스 때문에 `down`이 멈추지 않습니다. 삭제가 실패하면 서비스에 물어보고, 배포했던 계정에서
"없음"이라고 답하면 기록만 지웁니다(지금은 Cloudflare, Neon, Render). 그 밖의 실패에서는 여전히 멈춥니다.

## dashboard

`127.0.0.1`에 페이지를 띄우고(`--port`가 없으면 8081) 실행할 때마다 바뀌는 무작위 토큰이 든 주소를 출력합니다.
`--env <이름>`을 주면 해당 환경만 따로 다루며 상단에 환경 배지를 띄웁니다. 페이지는
`stack.yaml`을 읽고 쓰며(모든 수정은 `plan`·`up`과 같은 스키마로 검사하고 파일의 주석은 그대로 둠), 배치와 실시간 사용량을
보여 주고, 페이지에서 확인하면 `up --yes`를 실행하며 로그를 실시간으로 보여 줍니다. 페이지에 넣은 시크릿 값은 키체인에만
저장됩니다. [대시보드](./dashboard.md)를 보세요.

## watch

측정값은 `.freeweave/usage.jsonl`에 35일 동안 남깁니다. 쿼터가 `policy.warnAt`을 넘거나, 한도에 닿거나, 초기화 전에 바닥날 추세면
알립니다. 같은 알림은 6시간 동안 다시 보내지 않습니다. `relocate`를 제안하지만 직접 옮기지는 않습니다.

컴퓨팅 시간에 무료 한도가 있는 서비스는 측정할 때마다 `compute` 줄도 출력합니다. 이번 달 누적값과 이 속도면 월말에 얼마가
될지를 보여 줍니다.

```text
  compute · Google Cloud Run: 54,000 / 180,000 vCPU-s (30%, on pace for 167,400 this month) · 54,000 / 360,000 GiB-s (15%, on pace for 167,400 this month) · estimated
```

Cloud Run 값은 Cloud Monitoring(과금되는 인스턴스 시간 × 1 vCPU, 1 GiB)에서 읽습니다. Monitoring은 키의 프로젝트만 세지만
무료 한도는 결제 계정의 모든 프로젝트가 함께 쓰므로 `estimated`로 표시합니다.

스택에 `up`으로 배포한 `observability` 컴포넌트가 있으면, 측정값을 OTLP 게이지로 거기에도 보냅니다. 그래서 무료 한도를 앱의
지표와 함께 Grafana에서 보고 알림도 걸 수 있습니다: `freeweave_quota_used`, `freeweave_quota_limit`,
`freeweave_quota_ratio`이고 라벨은 `provider`, `key`, `confidence`입니다. 쿼터마다 시리즈 3개(서비스 5곳이면 약 50개,
Grafana Cloud Free 한도는 10,000개)입니다. `--no-metrics`로 끌 수 있습니다. 키체인이 없는 CI에서는
`OTEL_EXPORTER_OTLP_ENDPOINT`와 `OTEL_EXPORTER_OTLP_HEADERS`(`up`이 observability 컴포넌트에 준 값)를 설정하세요.

GitHub Actions에서 캐시로 기록을 이어 가며 돌릴 수 있습니다.

```yaml
on:
  schedule: [{ cron: "17 * * * *" }]
jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@v4
        with: { path: .freeweave, key: "freeweave-${{ github.run_id }}", restore-keys: freeweave- }
      - run: npx freeweave watch --once
        env:
          FREEWEAVE_CLOUDFLARE_TOKEN: ${{ secrets.FREEWEAVE_CLOUDFLARE_TOKEN }}
          FREEWEAVE_WEBHOOK_URL: ${{ secrets.FREEWEAVE_WEBHOOK_URL }}
```

## relocate

dry run은 단계, 승인, 막는 이유를 모두 보여 줍니다. `--apply`는 대상 서비스에 복사본을 만들고 확인한 뒤 그걸 읽는 컴포넌트를
다시 배포합니다. 원본은 `--finish` 전까지 건드리지 않으며, `--finish`가 원본을 지우고 30일 복귀 금지를 시작합니다.
`--rollback`은 되돌리고, `--resume`은 실패 후 이어서 합니다. 이전 중에는 `up`·`down`이 기다립니다.

Postgres는 데이터까지 옮깁니다. 원본을 읽기 전용으로 바꾸고 `pg_dump` → `pg_restore`로 복사한 뒤, 테이블별 행 수를 비교하고 나서야
백엔드를 바꿉니다. 원본 메이저 버전 이상의 PostgreSQL 클라이언트 도구가 필요합니다. 원본을 읽기 전용으로 못 바꾸면 쓰기를 직접
멈추고 `--resume --no-freeze`를 씁니다.
