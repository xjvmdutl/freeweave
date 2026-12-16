# 빠르게 시작하기

FreeWeave는 CLI입니다. Node.js 20 이상이 필요합니다.

```bash
npx freeweave --help
```

## 1. 앱 구성 적기

리포지토리에서:

```bash
npx freeweave init
```

약관 안내를 보여 준 뒤 `stack.yaml`을 씁니다. 앱을 알아보면 코드에서 초안을 만들고([`detect`](./commands#detect)),
판단마다 주석을 답니다. 못 알아보면 템플릿을 씁니다. 고치는 법은 [stack.yaml](./stack-yaml)에 있습니다.

## 2. 서비스마다 키 하나 등록

```bash
freeweave keys add cloudflare
freeweave keys add neon
```

키는 서비스에 실제로 확인한 뒤 OS 키체인(macOS 키체인, Windows 자격 증명 관리자, Linux Secret Service)에 저장합니다.
같은 서비스의 두 번째 계정은 거부합니다. 어떤 토큰을 어떤 권한으로 만들지는 [어댑터 페이지](/ko/adapters/)에 있습니다.
터미널 대신 `freeweave dashboard`의 **Secrets** 탭(또는 **Checks** 탭의 **Connect…** 버튼)에서도 바로 검증·등록할 수 있습니다.
CI에서는 `FREEWEAVE_<PROVIDER>_TOKEN` 환경 변수를 씁니다.

어떤 토큰을 어떤 범위로 만들지 모르겠으면 먼저 물어보세요.

```bash
freeweave keys add cloudflare --setup   # 콘솔 페이지와 체크할 권한
freeweave keys add cloudrun --setup --project my-project > setup.sh   # gcloud 스크립트 하나
```

`--setup`은 출력만 합니다. Cloudflare, Backblaze B2, TiDB Cloud는 들어갈 페이지, 고를 범위나 역할, 붙여 넣을 값을 알려
줍니다. Google Cloud Run은 Cloud Shell(또는 프로젝트 Owner로 로그인한 `gcloud`)에서 검토하고 실행할 스크립트 하나를
출력합니다. 스크립트는:

1. FreeWeave가 부르는 API를 켭니다(무료).
2. FreeWeave가 쓰는 `freeweave-deployer`와, 서비스가 실행될 역할 없는 서비스 계정 `freeweave-runtime`을 만듭니다.
3. 어댑터가 실제로 부르는 API에서 뽑은 프로젝트 역할 9개를 deployer에 줍니다: 탐색자(Browser), Service Usage 소비자,
   Cloud Run 관리자, Cloud Build 편집자, 로그 작성자, Artifact Registry 관리자, 스토리지 관리자, Cloud Scheduler 관리자,
   모니터링 뷰어. 서비스 계정 사용자 역할은 프로젝트 전체가 아니라 두 계정에만 줍니다. 프로젝트에 주면 기본 Compute 계정을
   포함해 모든 서비스 계정으로 행동할 수 있기 때문입니다. Service Usage 관리자와 서비스 계정 관리자는 없습니다. API를
   켜고 runtime 계정을 만드는 일은 스크립트가 직접 합니다.
4. JSON 키를 만들고 `keys add` 명령을 알려 줍니다. 조직이 키 생성을 막으면(`iam.disableServiceAccountKeyCreation`) 키를
   만들지 않고 [가장(impersonation)](#키-없이-google-cloud-run-쓰기)을 설정합니다. 정책은 절대 풀지 않습니다.
   `--keyless`를 주면 처음부터 그렇게 합니다.

## 3. 계획 보기

```bash
freeweave status          # 서비스별 실시간 사용량
freeweave plan --live -v  # 컴포넌트마다 어디로 가는지와 이유
```

`plan --live`는 키로 무엇을 할 수 있는지도 서비스에 물어보고(Google Cloud의 testIamPermissions, 읽기 전용), 빠진 권한마다
줘야 할 정확한 역할과 그 명령을 보여 줍니다.

```text
Permissions
✗ cloudrun: 2 permissions missing
    serviceusage.services.use   grant roles/serviceusage.serviceUsageConsumer  — call the project's APIs as the deployer
    monitoring.timeSeries.list  grant roles/monitoring.viewer  — read CPU, memory, requests and egress this month (usage only)
  To fix (review, then run them yourself):
    gcloud projects add-iam-policy-binding my-project --member serviceAccount:freeweave-deployer@my-project.iam.gserviceaccount.com --role roles/serviceusage.serviceUsageConsumer --condition None
    …
```

`up`도 아무것도 만들기 전에 같은 검사를 하고, 배포에 필요한 권한이 빠졌으면 멈춥니다. `status`만 쓰는 권한은 경고만
합니다. 지금은 Cloud Run에 이 검사가 있고, 다른 어댑터도 추가할 수 있습니다.

## 4. 배포

```bash
freeweave up
```

계획과 만들거나 다시 배포할 리소스 목록을 보여 주고, 확인을 받은 뒤에만 실행합니다. 바꾼 뒤 다시 실행하면
DB·스토리지는 그대로 두고 코드만 다시 배포합니다.

과금할 수 있는 서비스(Cloud Run, B2)에는 `up`이 먼저 [과금 방지 장치](./spend-guards.md)를 요구합니다. 킬 스위치가 달린 예산이나
$0 상한입니다. 무엇이 없는지는 `freeweave guard`가 보여 줍니다.

## 5. 한도 지키기

```bash
freeweave watch --webhook https://discord.com/api/webhooks/...
freeweave graph --live --open
```

## 가장 빠른 시작: GitHub 로그인만으로 (카드 등록 없음)

처음 배포할 때 결제 계정이나 신용카드 등록이 부담스럽다면, **Continue with GitHub** 버튼만으로 카드 없이 가입할 수 있는
조합부터 시작하세요.

| 레이어 | 서비스 (GitHub 로그인, 카드 불필요) |
| --- | --- |
| 프론트엔드 | Netlify (상업용 가능), Vercel (`usage: personal`) |
| 백엔드 | Render (Node.js, Python, Docker) |
| 데이터베이스 | Neon (Postgres), Supabase (Postgres), Turso (SQLite), Upstash (Redis) |

일반적인 풀스택 앱(정적 프론트엔드 + 백엔드 + Postgres)은 카드 등록 없이 아래 `stack.yaml` 하나로 시작할 수 있습니다.

```yaml
project: my-app
usage: personal          # 상업용이면 "commercial" (Vercel Hobby 등 비상업 플랜 자동 제외)

components:
  web:
    layer: frontend
    dist: ./web/dist
    spa: true
    proxy:
      /api: ${api.url}
  api:
    layer: backend
    runtime: node        # node | python | docker
    repo: https://github.com/you/my-app
    path: ./api
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
```

`npx freeweave init --accept-tos`로 초기화한 뒤, `npx freeweave dashboard`를 열어 **Checks** 탭의 **Connect…** 버튼으로
각 토큰을 바로 붙여 넣거나 터미널에서 `npx freeweave keys add <provider>`를 실행하면 됩니다. 과금 가능성이 있는 서비스
(Google Cloud Run, Backblaze B2)는 실제로 필요해졌을 때 추가해도 늦지 않습니다.

## 예제로 해 보기

빌드 단계 없는 Cloudflare 전용 예제(정적 페이지, Worker, D1, R2)가 있습니다.

```bash
git clone https://github.com/xjvmdutl/freeweave && cd freeweave/examples/cloudflare-edge
npx freeweave init --accept-tos
npx freeweave keys add cloudflare
npx freeweave up
```

## 키 없이 Google Cloud Run 쓰기

서비스 계정 키를 막는 조직이 많습니다(`constraints/iam.disableServiceAccountKeyCreation`). FreeWeave는 키가 없어도
됩니다. 가장(impersonation)으로 deployer처럼 행동하므로 오래 사는 비밀이 Google 밖으로 나가지 않고, 정책도 그대로 둡니다.

**내 컴퓨터에서.** 내 계정이 deployer의 토큰을 만들 수 있게 하고(키를 못 만들 때나 `--keyless`일 때 설정 스크립트가 해 줌),
`gcloud`가 쓰는 파일을 FreeWeave에 넘깁니다.

```bash
gcloud iam service-accounts add-iam-policy-binding freeweave-deployer@my-project.iam.gserviceaccount.com \
  --member user:you@example.com --role roles/iam.serviceAccountTokenCreator
gcloud auth application-default login --impersonate-service-account freeweave-deployer@my-project.iam.gserviceaccount.com
freeweave keys add cloudrun --token-stdin < ~/.config/gcloud/application_default_credentials.json
```

이 파일에는 키가 아니라 gcloud 로그인의 refresh token이 들어 있습니다. FreeWeave는 다른 토큰처럼 키체인에 두고, 쓸 때마다
deployer의 1시간짜리 토큰으로 바꿉니다. 조직이 로그인을 만료시키면 `gcloud auth application-default login`을 다시 하세요.

**CI에서(Workload Identity Federation).** GitHub Actions는 자기 OIDC 토큰으로 신원을 증명하고, Google은 리포 하나만
믿습니다. 한 번만:

```bash
gcloud iam workload-identity-pools create github --project my-project --location global
gcloud iam workload-identity-pools providers create-oidc github --project my-project --location global \
  --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition "assertion.repository == 'you/app'"
gcloud iam service-accounts add-iam-policy-binding freeweave-deployer@my-project.iam.gserviceaccount.com \
  --project my-project --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/you/app"
```

워크플로에서는 `google-github-actions/auth`가 자격 증명 설정 파일(비밀 없음)을 쓰고, FreeWeave가 그것을 Cloud Run 토큰으로
읽습니다.

```yaml
permissions: { contents: read, id-token: write }
steps:
  - uses: actions/checkout@v4
  - uses: google-github-actions/auth@v2
    with:
      workload_identity_provider: projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/github
      service_account: freeweave-deployer@my-project.iam.gserviceaccount.com
  - run: FREEWEAVE_CLOUDRUN_TOKEN="$(cat "$GOOGLE_APPLICATION_CREDENTIALS")" npx freeweave up --yes
    env:
      FREEWEAVE_SECRETS: ${{ secrets.FREEWEAVE_SECRETS }}
      FREEWEAVE_SECRETS_PASSPHRASE: ${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
```

묶음은 `freeweave secrets export --no-tokens`로 내보내 Cloud Run 키가 들어가지 않게 하세요([시크릿](./secrets)).
FreeWeave는 OIDC 토큰을 파일이나 URL에서 읽습니다. AWS나 외부 프로그램에서 받는 설정은 지원하지 않습니다.
