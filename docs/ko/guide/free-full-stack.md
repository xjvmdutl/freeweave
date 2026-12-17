---
description: 신용카드 없이 풀스택 앱(프론트엔드, 백엔드, Postgres)을 무료로 배포하는 방법. Netlify나 Vercel, Render, Neon 무료 플랜을 FreeWeave로 연결합니다.
---

# 신용카드 없이 풀스택 앱 무료로 배포하기

정적 프론트엔드, 백엔드, Postgres DB를 각각 다른 서비스의 무료 플랜에 올리면 월 0원에 운영할 수 있습니다.
프론트엔드는 **Netlify나 Vercel**, 백엔드는 **Render**, DB는 **Neon**(또는 Supabase)입니다. 세 곳 모두 GitHub로
가입하고 카드가 필요 없습니다. FreeWeave가 세 가지를 만들고, DB 주소는 백엔드에, 백엔드 주소는 프론트엔드에
넘겨 주고, 무료 한도가 바닥나기 전에 알려 줍니다.

## 무료로 받는 것

| 부분 | 서비스 | 무료 플랜 요약 |
| --- | --- | --- |
| 프론트엔드 | Netlify (상업용 가능) 또는 Vercel (개인용만) | CDN 붙은 정적 사이트. Netlify 월 300 크레딧, Vercel 월 100 GB 대역폭 |
| 백엔드 | Render (개인용만) | Node.js, Python, Docker. 월 750 인스턴스 시간. 약 15분 유휴 후 잠들고 깨어나는 데 약 1분 |
| DB | Neon 또는 Supabase (상업용 가능) | Postgres. Neon 프로젝트당 1,000 MB, Supabase 프로젝트당 500 MB |

13개 서비스의 정확한 숫자는 [클라우드 무료 플랜 한도 비교](../free-tier-limits)에 있습니다. 상업용 앱이면
`usage: commercial`을 적으세요. 약관상 금지된 플랜(Vercel Hobby, Render 무료 플랜, Turso 무료 플랜)을 제외합니다.

## 순서

1. **설치 없이:** `npx freeweave`로 바로 실행합니다(Node.js 20 이상).
2. **`stack.yaml`에 앱을 적습니다.** 기존 레포라면 `npx freeweave init --accept-tos`가 코드를 보고 초안을 만듭니다.
   직접 쓰면 이렇습니다.

   ```yaml
   project: my-app
   usage: personal

   components:
     web:
       layer: frontend
       dist: ./web/dist
       spa: true
       proxy:
         /api: ${api.url}
     api:
       layer: backend
       runtime: node
       repo: https://github.com/you/my-app
       path: ./api
       env:
         DATABASE_URL: ${db.url}
     db:
       layer: database
       engine: postgres
   ```

3. **서비스마다 API 키 하나를 등록합니다**(OS 키체인에만 저장, 파일에는 남지 않음).

   ```bash
   npx freeweave keys add netlify
   npx freeweave keys add render
   npx freeweave keys add neon
   ```

4. **계획을 확인하고 배포합니다.**

   ```bash
   npx freeweave plan   # 각 부분이 어느 서비스로, 왜
   npx freeweave up     # 세 가지를 만들고 배포하고 연결
   ```

5. **무료로 유지합니다.** `npx freeweave watch`가 실제 사용량을 읽어 한도가 바닥나기 전에 터미널, Discord, Slack으로
   알립니다. 플랜을 넘어서면 `npx freeweave relocate`가 컴포넌트를(Postgres 데이터 포함) 옮깁니다.

## 알아 둘 점

- **콜드 스타트:** Render 무료 백엔드는 유휴 시 잠들어서 한동안 조용하다가 온 첫 요청이 느립니다. Neon도 약 5분
  유휴 후 컴퓨트를 멈추고 다음 연결 때 다시 켭니다.
- **용량 한도:** 무료 DB는 수백 MB에서 1 GB 정도라 사이드 프로젝트에는 충분하지만 큰 데이터에는 맞지 않습니다.
- **약관:** 서비스당 계정 하나입니다. 무료 한도를 늘리려고 계정을 더 만들지 마세요. FreeWeave가 이것과 상업용
  필터를 코드로 강제합니다. [약관 준수](./compliance)를 보세요.

서버 한 대에 전부 직접 운영하고 싶다면 셀프 호스팅 PaaS가 더 맞습니다. [비교](./comparison)를 보세요.
