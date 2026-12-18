---
description: 카드 없이 쓸 수 있는 무료 클라우드 DB 정리 — Postgres(Neon, Supabase), MySQL(TiDB Cloud), SQLite(Turso), Redis(Upstash)의 저장 용량, 유휴 시 동작, 상업적 이용 가능 여부.
---

# 신용카드 없이 무료 데이터베이스 쓰기

사이드 프로젝트용 DB는 카드 등록 없이 0원으로 쓸 수 있습니다. Postgres는 **Neon**이나 **Supabase**, MySQL은
**TiDB Cloud**, SQLite는 **Turso**, Redis는 **Upstash**입니다. 무료 플랜 용량은 수백 MB에서 몇 GB 정도입니다.
엔진을 먼저 고르고, 그다음 용량과 상업적 이용 가능 여부로 고르면 됩니다.

## 한눈에 보기

| 엔진 | 서비스 | 무료 용량 | 알아 둘 점 | 상업적 이용 |
| --- | --- | --- | --- | --- |
| Postgres | Neon | 프로젝트당 1 GB (전체 20 GB) | 5분 유휴 후 컴퓨트가 멈추고, 다음 접속 때 깨어남 | 가능 |
| Postgres | Supabase | 프로젝트당 500 MB, 무료 프로젝트 2개 | 파일 저장소 1 GB와 인증도 함께 제공 | 가능 |
| MySQL | TiDB Cloud Starter | 인스턴스당 5 GiB, 인스턴스 5개 | 월 한도를 다 쓰면 과금이 아니라 속도 제한 | 가능 |
| SQLite | Turso | 전체 5 GB, DB 100개 | 월 5억 행 읽기, 1천만 행 쓰기 | 불가 (개인·내부용) |
| Redis | Upstash | 250 MB, DB 1개 | 월 50만 명령, 1주일 요청이 없으면 삭제될 수 있음 | 가능 |

다섯 곳 모두 카드 없이 시작합니다. 한도는 2026년 12월에 각 서비스의 가격 페이지에서
확인했습니다. 서비스별 확인 날짜와 출처는 [클라우드 무료 플랜 한도 비교](../free-tier-limits)에 있습니다.

MongoDB Atlas(M0, 512 MB)와 Cloudflare D1(SQLite, DB당 500 MB)도 무료이고 FreeWeave가 지원합니다.

## 무엇을 고를까?

- **ORM(Prisma, Drizzle, SQLAlchemy)을 쓰는 일반 웹 앱:** Neon의 Postgres. 인증과 파일 저장소도 필요하면 Supabase.
- **이미 MySQL 코드가 있다면:** TiDB Cloud Starter. MySQL 프로토콜을 쓰고 무료 용량이 가장 큽니다.
- **작은 DB가 여러 개 필요하다면(사용자·테넌트마다 하나):** Turso, DB 100개까지, 개인용만.
- **캐시, 요청 제한, 세션:** Upstash Redis. 유일한 데이터 사본을 여기에 두지는 마세요.
- **수익을 낼 서비스라면:** 위 표에서 "가능"인 곳만 쓰세요. Turso 무료 플랜은 비상업용입니다.

## 만들고 백엔드에 연결하기

FreeWeave에서는 서비스가 아니라 엔진만 적습니다. 조건에 맞는 무료 플랜을 골라 DB를 만들고, 접속 문자열을 그 DB를
쓰는 컴포넌트에 넣어 줍니다.

```yaml
project: my-app
usage: personal          # "commercial"이면 Turso 무료 플랜은 건너뜀

components:
  api:
    layer: backend
    runtime: node
    repo: https://github.com/you/my-app
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres     # mysql, sqlite, redis, mongodb도 가능
```

```bash
npx freeweave keys add neon   # 서비스마다 API 키 하나 (OS 키체인에 저장)
npx freeweave plan            # 어느 서비스를 왜 골랐는지 보여 줌
npx freeweave up
npx freeweave watch           # 용량이나 월 한도가 바닥나기 전에 알림
```

DB가 플랜보다 커지면 `npx freeweave relocate`로 옮길 수 있습니다(Postgres는 데이터까지). 프론트엔드·백엔드·DB를
한꺼번에 올리려면 [카드 없이 풀스택 앱 무료로 배포하기](./free-full-stack)를 보세요.

## 단점

- **콜드 스타트:** Neon은 유휴 컴퓨트를 멈추므로 한동안 조용하다가 들어온 첫 쿼리가 느립니다.
- **비활성:** Upstash는 1주일 동안 요청이 없는 무료 DB를 지울 수 있고, Atlas는 30일 동안 접속이 없는 무료 클러스터를
  일시 정지합니다.
- **서비스당 계정 하나:** 무료 한도를 늘리려고 계정을 여러 개 만드는 건 대부분의 약관 위반입니다. FreeWeave는 이를
  하지 않습니다. [약관 준수](./compliance)를 보세요.
