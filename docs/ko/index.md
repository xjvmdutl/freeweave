---
layout: home
hero:
  name: FreeWeave
  text: 여러 무료 플랜을 하나의 스택으로, 약관 안에서.
  tagline: 서비스마다 API 키 하나를 등록하면 실시간 사용량을 보고 프론트엔드·백엔드·DB·스토리지를 가장 알맞은 무료 플랜에 배치하고, 배포하고, 서로 연결하고, 한도가 차기 전에 알려 줍니다.
  image:
    src: /logo.svg
    alt: FreeWeave
  actions:
    - theme: brand
      text: 시작하기
      link: /ko/guide/getting-started
    - theme: alt
      text: 약관 준수 방식
      link: /ko/guide/compliance
    - theme: alt
      text: GitHub
      link: https://github.com/xjvmdutl/freeweave
features:
  - icon: ⚖️
    title: 약관을 코드로 강제
    details: 서비스당 계정 1개, 상업용 필터, 30일 내 되돌아가기 금지, 한도 우회 금지 조항이 있으면 수동 이전만. 어느 것도 끌 수 없습니다.
  - icon: 📊
    title: 실시간 배치
    details: 레이어·엔진·약관·쿼터로 먼저 거르고, 여유·지연·같은 네트워크·안정성 점수로 고릅니다. 입력이 같으면 계획도 같습니다.
  - icon: 🔗
    title: 배포와 연결
    details: "up이 D1, R2, Workers, Neon·Supabase DB, 정적 프론트엔드를 의존 순서대로 만들고 URL과 접속 문자열을 넘겨 줍니다. 비밀값은 OS 키체인에만 둡니다."
  - icon: 🔭
    title: 감시하고 옮기기
    details: "watch가 한도 소진 시점을 예측하고, relocate가 승인과 롤백을 거쳐 컴포넌트를(Postgres 데이터 포함) 옮깁니다."
---

<div class="fw-section">

## 30초 만에 해 보기

계정·키·카드 없이 먼저 구경해 보세요. 예제 앱의 배치 결과, 한도 경고, 대시보드를 가짜 데이터로 보여 줍니다.

```bash
npx freeweave demo
```

그다음 내 앱으로. 배치 계획까지는 계정이 필요 없고, 실제 배포에는 카드 없는 무료 Neon API 키 하나면 됩니다.

```bash
npx freeweave init --accept-tos   # stack.yaml: DB 하나 (기존 코드가 있으면 코드에서 초안 작성)
npx freeweave plan                # 컴포넌트마다 어디에, 왜
npx freeweave keys add neon       # 키 → OS 키체인
npx freeweave up                  # DB 생성
```

## 13개 서비스, `stack.yaml` 하나

<p class="fw-lede">어댑터 페이지마다 무료 한도, FreeWeave가 지키는 약관, 토큰 만드는 법이 있습니다.</p>

<div class="fw-providers">
  <a class="fw-provider" href="/ko/adapters/cloudflare"><strong>Cloudflare</strong><span>Workers · D1 · R2 · Queues</span></a>
  <a class="fw-provider" href="/ko/adapters/vercel"><strong>Vercel</strong><span>프론트엔드</span></a>
  <a class="fw-provider" href="/ko/adapters/netlify"><strong>Netlify</strong><span>프론트엔드</span></a>
  <a class="fw-provider" href="/ko/adapters/render"><strong>Render</strong><span>백엔드 (Docker, Node.js, Python)</span></a>
  <a class="fw-provider" href="/ko/adapters/cloudrun"><strong>Google Cloud Run</strong><span>백엔드 (Docker)</span></a>
  <a class="fw-provider" href="/ko/adapters/neon"><strong>Neon</strong><span>Postgres</span></a>
  <a class="fw-provider" href="/ko/adapters/supabase"><strong>Supabase</strong><span>Postgres</span></a>
  <a class="fw-provider" href="/ko/adapters/tidb"><strong>TiDB Cloud</strong><span>MySQL</span></a>
  <a class="fw-provider" href="/ko/adapters/turso"><strong>Turso</strong><span>SQLite</span></a>
  <a class="fw-provider" href="/ko/adapters/atlas"><strong>MongoDB Atlas</strong><span>MongoDB</span></a>
  <a class="fw-provider" href="/ko/adapters/upstash"><strong>Upstash</strong><span>Redis · QStash</span></a>
  <a class="fw-provider" href="/ko/adapters/b2"><strong>Backblaze B2</strong><span>오브젝트 스토리지</span></a>
  <a class="fw-provider" href="/ko/adapters/grafana"><strong>Grafana Cloud</strong><span>관측</span></a>
</div>

## 스택 전체를 한눈에

<p class="fw-lede"><code>freeweave graph</code>와 <code>freeweave dashboard</code>가 컴포넌트가 어디서 돌고, 어떻게 연결되고, 무료 한도가 얼마나 남았는지 보여 줍니다.</p>

<img class="fw-shot" src="../stack-graph.png" alt="스택 그래프: Cloudflare의 프론트엔드, Render의 API, Neon의 DB가 클라우드 간 연결로 이어지고 서비스별 무료 한도 게이지가 보임" loading="lazy">

## 클라우드를 넘는 비공개 연결

<p class="fw-lede">백엔드에 <code>ingress: internal</code>을 적으면 <code>stack.yaml</code>에서 연결된 컴포넌트만 호출할 수 있습니다. 연결마다 서명하고, 나머지는 401을 받습니다.</p>

<img class="fw-shot" src="../mesh-demo.gif" alt="Cloudflare에서 freeweave up: internal api로 가는 두 연결 확인, 직접 curl은 401, 웹 프록시를 거친 같은 요청은 서명되어 도착" loading="lazy">

<div class="fw-cta">

**무료, MIT 라이선스. 호스팅 서비스도 유료 플랜도 없습니다.** 내 컴퓨터나 CI에서 내 계정으로 실행됩니다.

[시작하기 →](/ko/guide/getting-started) · [자주 묻는 질문](/ko/guide/faq) · [Coolify·Dokploy와 비교](/ko/guide/comparison) · [GitHub에서 Star](https://github.com/xjvmdutl/freeweave)

</div>

</div>
