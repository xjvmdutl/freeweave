# FreeWeave

**여러 클라우드의 무료 플랜을 약관을 지키면서 하나의 스택으로 엮어 주는 오픈소스 CLI**

[English](README.md) · 한국어

서비스마다 계정 하나씩 API 토큰을 등록하고 `stack.yaml`에 앱에 필요한 것(프론트, 백엔드, DB, 스토리지)만 적으면,
FreeWeave가 실시간 무료 한도 여유, 리전, 같은 서비스끼리 묶기, 사용량 측정 신뢰도를 보고 어디에 둘지 정합니다.
그다음 리소스를 만들고 서로 연결(DB 접속 정보, API URL, 바인딩)해 주며, 한도가 차기 전에 알려 줍니다.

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

각 서비스의 무료 한도와 약관은 공식 문서로 확인했고(2026-12-04), 어댑터 코드에 출처 링크가 있습니다.
**각 서비스 약관을 지킬 책임은 사용자에게 있습니다.**

## 빠르게 시작하기

```bash
git clone https://github.com/xjvmdutl/freeweave.git && cd freeweave
pnpm install && pnpm build
alias freeweave="node $(pwd)/packages/cli/dist/index.js"

cd examples/cloudflare-edge     # Worker + D1 + R2, 전부 Cloudflare 무료 플랜
freeweave init --accept-tos
freeweave keys add cloudflare   # 토큰 입력 → 계정 확인 → OS 키체인에 저장
freeweave status                # 실시간 무료 한도 사용량
freeweave up                    # 계획과 작업 목록을 보여 주고, 확인 후 배포
```

## 할 수 있는 것

| 서비스 | 토큰 확인 | 사용량 추적 | 배포 |
| --- | --- | --- | --- |
| Cloudflare | ✓ | Workers 요청 수, D1, R2 | D1, R2, Worker |
| Supabase | ✓ | 활성 프로젝트, DB, Storage | Postgres 프로젝트 |
| Neon | ✓ | 스토리지 | Postgres 프로젝트 |
| Vercel | ✓ | 공개 사용량 API 없음 | 예정 |

- 이미 있는 DB와 버킷은 다시 만들지 않고, 코드만 재배포합니다.
- 비밀번호와 접속 정보는 OS 키체인에만 저장하고 `state.json`에는 남기지 않습니다.
- 배치 결정은 결정적인 순수 함수입니다. 같은 입력이면 같은 결과가 나옵니다.

## 기여하기

[CONTRIBUTING.md](CONTRIBUTING.md)를 참고해 주세요. 지금 가장 도움이 되는 기여는 새 서비스 어댑터
(Netlify, Render, Turso, Upstash 등)와 각 서비스의 무료 한도·약관 검증입니다.

## 라이선스

MIT
