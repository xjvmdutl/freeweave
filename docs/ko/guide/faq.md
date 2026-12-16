---
description: FreeWeave에 대해 자주 묻는 질문. FreeWeave는 여러 클라우드의 무료 플랜을 하나의 스택으로 묶고, 서비스별 약관을 코드로 지키는 오픈소스 CLI입니다.
---

# 자주 묻는 질문

FreeWeave는 여러 클라우드의 무료 플랜을 하나의 스택으로 묶고, 서비스별 약관을 코드로 지키는 오픈소스 CLI입니다.
자주 받는 질문을 모았고, 답은 각 항목의 첫 문장에 있습니다.

## FreeWeave는 무엇인가요?

FreeWeave는 `stack.yaml` 하나로 앱 하나를 여러 클라우드의 무료 플랜에 나눠 배포하는 오픈소스(MIT) 명령줄 도구입니다.
프론트엔드, 백엔드, DB, 스토리지, 큐, 관측 도구 같은 구성 요소를 적으면, 실시간 사용량을 보고 각각에 맞는 무료
플랜을 골라 만들고, URL과 접속 문자열을 서로 넘겨 주고, 무료 한도가 바닥나기 전에 알려 줍니다.

## FreeWeave는 무료인가요?

네. FreeWeave 자체는 MIT 라이선스의 무료 도구이고, 호스팅 서비스나 유료 플랜이 없습니다. 내 컴퓨터(또는 CI)에서
내 계정으로 실행됩니다. 클라우드 쪽에서 요금이 나올 수 있는지는 플랜마다 다릅니다. 대부분의 무료 플랜은 한도에
닿으면 거부하거나 멈추거나 느려지지만, 몇몇은 결제 수단이 필요합니다. 그런 서비스에는 배포 전에
[과금 방지 장치](./spend-guards)를 요구합니다. 다만 결제 데이터가 늦게 집계되므로, 이 장치는 예상 밖의 요금을
줄여 줄 뿐 정확히 0원을 약속하지는 못합니다.

## 신용카드 없이 앱을 무료로 배포하려면?

카드가 필요 없는 무료 플랜을 쓰면 됩니다. 프론트엔드는 Netlify나 Vercel, 백엔드는 Render, DB는 Neon·Supabase·Turso·
Upstash입니다. 모두 GitHub로 가입할 수 있습니다. 정적 프론트엔드 + 백엔드 + Postgres 앱이면 이런 계정 세 개면
충분하고, `stack.yaml` 예시는 [빠르게 시작하기](./getting-started)에 있습니다. 가장 빠르게 해 보려면 무료 Neon API 키
하나면 됩니다.

```bash
npx freeweave init --accept-tos
npx freeweave keys add neon
npx freeweave up
```

## 어떤 클라우드를 지원하나요?

여섯 레이어에 걸쳐 13개 서비스를 지원합니다.

| 레이어 | 서비스 |
| --- | --- |
| 프론트엔드 | Cloudflare Workers, Vercel, Netlify |
| 백엔드 | Cloudflare Workers, Render (Docker, Node.js, Python), Google Cloud Run (Docker) |
| DB | Neon, Supabase (Postgres) · TiDB Cloud (MySQL) · Turso, Cloudflare D1 (SQLite) · MongoDB Atlas · Upstash (Redis) |
| 스토리지 | Cloudflare R2, Backblaze B2 |
| 큐 | Cloudflare Queues, Upstash QStash |
| 관측 | Grafana Cloud |

새 서비스는 누구나 추가할 수 있습니다. [어댑터 만들기](./writing-an-adapter)를 보세요.

## 무료 플랜 여러 개를 함께 쓰면 약관 위반 아닌가요?

각 서비스의 약관을 지키면 문제없고, 중요한 규칙은 FreeWeave가 코드로 강제합니다. *서로 다른* 서비스의 무료 플랜을
조합할 뿐 한 서비스의 무료 플랜을 불려 쓰지 않습니다. 서비스당 계정 하나, 자동 가입 없음, 상업용 필터, 30일 안에
원래 서비스로 되돌아가기 금지, 약관이 한도 우회를 금지하면 자동 이전 금지이고, 어느 것도 끌 수 없습니다.
자세한 내용은 [약관 준수](./compliance)에 있습니다. 각 서비스의 약관을 지킬 책임은 사용자에게 있습니다.

## 상업용 프로젝트에도 쓸 수 있나요?

네. `stack.yaml`에 `usage: commercial`을 적으면, 약관상 비상업용인 플랜(Vercel Hobby, Turso 무료 플랜 등)과 아직
검토하지 않은 플랜을 모두 제외합니다. 각 어댑터 페이지에 약관 내용과 근거 조항이 있습니다.

## 무료 한도에 닿으면 어떻게 되나요?

`freeweave watch`가 서비스별 실제 사용량을 읽어 한도가 언제 바닥날지 예측하고, 그 전에 터미널이나 Discord·Slack
웹훅으로 알립니다. 스스로 옮기지는 않고 할 수 있는 이전을 알려 줄 뿐이며, `freeweave relocate`가 승인과 롤백을
거쳐 컴포넌트를 다른 서비스로 옮깁니다(Postgres 데이터 포함).

## Heroku 대체제인가요?

일부는 맞습니다. Heroku처럼 앱을 적으면 배포해 주지만, FreeWeave라는 플랫폼은 따로 없습니다. 다른 회사의 관리형
무료 플랜(Cloudflare, Render, Neon 등)에 배포하고 서로 연결합니다. 직접 운영하는 서버 한 대에 PaaS를 두고 싶다면
Coolify나 Dokploy 같은 셀프 호스팅 도구가 더 맞습니다. [비교](./comparison)를 보세요.

## API 토큰과 비밀값은 어디에 저장되나요?

운영체제 키체인(macOS 키체인, Windows 자격 증명 관리자, Linux Secret Service)에만 저장되고 파일에는 남지 않습니다.
`state.json`에는 리소스 ID와 공개 URL만 들어갑니다. CI에서는 `FREEWEAVE_<PROVIDER>_TOKEN` 환경 변수를 씁니다.
[시크릿](./secrets)을 보세요.

## 다른 클라우드에 있는 서비스끼리 비공개로 통신할 수 있나요?

네. 백엔드에 `ingress: internal`을 적으면 `stack.yaml`에서 연결된 컴포넌트만 호출할 수 있습니다. 호출하는 쪽은
연결마다 따로 만든 키로 요청에 서명하고, 백엔드는 그 밖의 요청을 401로 거부합니다. `freeweave up`이 연결을 하나씩
실제로 확인합니다. [내부 연결 (mesh)](./mesh)를 보세요.

## AI 코딩 에이전트와 함께 쓸 수 있나요?

네. `freeweave mcp`는 MCP 서버라서 Claude Code 같은 MCP 클라이언트가 코드를 보고 `stack.yaml` 초안을 만들고, 배치
계획·사용량 확인·배포까지 할 수 있습니다. 설정: `claude mcp add freeweave -- npx -y freeweave mcp`.
[Claude Code (MCP)](./mcp)를 보세요.

## 웹 화면도 있나요?

네. `freeweave dashboard`가 `127.0.0.1`에 로컬 대시보드를 엽니다(실행할 때마다 바뀌는 토큰 필요). 스택을 그래프로
보여 주고, 편집, 클라우드 키 등록, 사용량·상태 확인, 배포를 할 수 있습니다. [대시보드](./dashboard)를 보세요.

## 실행하려면 무엇이 필요한가요?

Node.js 20 이상입니다. `npm i -g freeweave`로 설치하거나 `npx freeweave`로 바로 실행하세요.
