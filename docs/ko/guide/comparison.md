---
description: FreeWeave를 무료 플랜을 직접 조합하는 방법, 그리고 Coolify·Dokploy 같은 셀프 호스팅 PaaS와 비교합니다.
---

# 비교

FreeWeave는 앱 하나를 여러 서비스의 관리형 무료 플랜에 나눠 배포하고, 한도와 약관 안에서 유지합니다. 직접 운영하는
플랫폼이 아니라서 FreeWeave 서버는 없습니다. 자주 비교되는 두 가지와 견줘 봤습니다.

## FreeWeave vs 무료 플랜 직접 조합

직접 조합해도 됩니다. FreeWeave는 그중 잘 깨지는 부분을 자동으로 처리합니다. 쓰는 무료 플랜은 같고, 달라지는 건
그 사이의 일입니다.

| | 직접 | FreeWeave |
| --- | --- | --- |
| 서비스 고르기 | 요금 페이지를 하나씩 읽기 | 레이어·엔진·약관·실시간 여유로 거른 뒤 점수로 선택. 입력이 같으면 계획도 같음 |
| 리소스 만들기 | 서비스마다 대시보드나 CLI | `freeweave up`이 의존 순서대로. 바뀌지 않은 코드는 건너뜀 |
| 접속 문자열, URL, CORS | 대시보드 사이에서 복사 | `${component.output}` 참조로 자동 입력 |
| 비밀값 | 대시보드마다 붙여 넣기 | OS 키체인. `stack.yaml`에는 참조만 |
| 내 프론트엔드만 부를 수 있는 백엔드 | 인증을 직접 구현 | `ingress: internal`: 연결별 서명, 나머지는 401 |
| 무료 한도 | 사이트가 멈추고 나서 알게 됨 | `watch`가 실제 사용량을 읽고 소진 시점을 예측해 미리 알림 |
| 다른 서비스로 옮기기 | 수동 이전 | `relocate`: 승인과 롤백 (Postgres 데이터 포함) |
| 서비스 약관 | 직접 기억 | 서비스당 계정 1개, 상업용 필터, 30일 내 되돌아가기 금지를 코드로 강제 |

## FreeWeave vs Coolify, Dokploy

Coolify와 Dokploy는 셀프 호스팅 플랫폼입니다. 내가 준비한 서버에 설치하면 그 서버에서 앱과 DB를 Docker 컨테이너로
돌립니다. FreeWeave는 내 서버에서 아무것도 돌리지 않고, 컴포넌트마다 다른 회사의 관리형 무료 플랜에 배포합니다.

| | FreeWeave | Coolify | Dokploy |
| --- | --- | --- | --- |
| 정체 | CLI (로컬 대시보드, MCP 서버 포함) | 앱·DB·서비스용 셀프 호스팅 플랫폼 | 컨테이너 배포용 셀프 호스팅 플랫폼 |
| 앱이 도는 곳 | 관리형 무료 플랜: Cloudflare, Render, Neon, Supabase, Vercel… | 내가 관리하는 서버의 Docker (SSH 연결) | 내 VPS의 Docker |
| 필요한 서버 | 없음 | Coolify용 최소 2코어 CPU, 2GB RAM, 10GB 디스크 | 최소 2GB RAM, 30GB 디스크 |
| DB | 관리형 (Neon, Supabase, TiDB, Turso, D1, Atlas, Upstash) | 내 서버의 컨테이너 | 내 서버의 컨테이너 |
| 유료 옵션 | 없음 | Coolify Cloud 월 $5부터 (서버는 별도) | Dokploy Cloud 월 $19.99부터 (서버 포함) |
| 라이선스 | MIT | Apache-2.0 | Apache-2.0 (proprietary로 표시된 디렉터리 제외) |
| 작은 앱 비용 | 무료 플랜이면 0원 | 소프트웨어는 무료, 서버 비용은 별도 | 소프트웨어는 무료, 서버 비용은 별도 |

**FreeWeave가 맞는 경우:** 월 0원에 관리할 서버가 없기를 원하고, 무료 플랜의 제약(Render 콜드 스타트, DB 용량 한도,
요청 수 한도)을 감수할 수 있을 때.
**Coolify나 Dokploy가 맞는 경우:** 이미 서버가 있거나, 오래 도는 프로세스나 무료 플랜보다 많은 자원이 필요하거나,
모든 것을 한곳에서 직접 관리하고 싶을 때.

Coolify와 Dokploy 내용은 2026년 12월에 공식 사이트와 문서(coolify.io, dokploy.com)에서 확인했습니다. 최신 정보는
그쪽에서 확인하세요.
