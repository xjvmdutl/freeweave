<script setup lang="ts">
import { computed, ref } from "vue";
import { analyzeCapacity, freeTierWarnings, parseStack, plan, type AdapterMeta } from "../../../packages/core/dist/browser.js";
import rawMetas from "../adapter-metas.json";

const props = withDefaults(defineProps<{ lang?: "en" | "ko" }>(), { lang: "en" });
const metas = rawMetas as AdapterMeta[];

const project = ref("my-app");
const usage = ref<"personal" | "commercial">("personal");
const regionHint = ref("ap-northeast");
const noCardOnly = ref(false);

const frontend = ref<"none" | "spa">("spa");
const backend = ref<"none" | "node-edge" | "node" | "python" | "docker">("node-edge");
const database = ref<"none" | "postgres" | "mysql" | "sqlite" | "mongodb">("postgres");
const cache = ref(false);
const storage = ref(false);
const queue = ref(false);
const observability = ref(false);
const email = ref(false);
const copied = ref(false);

const excluded = ref<Set<string>>(new Set());

function toggleProvider(id: string) {
  const next = new Set(excluded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  excluded.value = next;
}

function applyPreset(name: "saas" | "edge" | "docker" | "db") {
  excluded.value = new Set();
  if (name === "saas") {
    frontend.value = "spa";
    backend.value = "node";
    database.value = "postgres";
    cache.value = false;
    storage.value = false;
    queue.value = false;
    observability.value = false;
    email.value = true;
  } else if (name === "edge") {
    frontend.value = "spa";
    backend.value = "node-edge";
    database.value = "sqlite";
    cache.value = false;
    storage.value = true;
    queue.value = true;
    observability.value = false;
    email.value = false;
  } else if (name === "docker") {
    frontend.value = "spa";
    backend.value = "docker";
    database.value = "postgres";
    cache.value = true;
    storage.value = false;
    queue.value = false;
    observability.value = true;
    email.value = false;
  } else {
    frontend.value = "none";
    backend.value = "none";
    database.value = "postgres";
    cache.value = false;
    storage.value = false;
    queue.value = false;
    observability.value = false;
    email.value = false;
  }
}

const yamlText = computed(() => {
  const lines: string[] = [
    `project: ${project.value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "my-app"}`,
    `usage: ${usage.value}`,
    `regionHint: ${regionHint.value}`,
    "",
    "components:",
  ];
  const hasApi = backend.value !== "none";
  if (frontend.value === "spa") {
    lines.push("  web:");
    lines.push("    layer: frontend");
    lines.push("    dist: ./dist");
    lines.push("    spa: true");
    if (hasApi) {
      lines.push("    proxy:");
      lines.push("      /api: ${api.url}");
    }
  }
  if (hasApi) {
    lines.push("  api:");
    lines.push("    layer: backend");
    lines.push(`    runtime: ${backend.value}`);
    if (backend.value === "node-edge") lines.push("    main: ./src/index.ts");
    if (backend.value === "docker") lines.push("    path: ./api");
    const env: string[] = [];
    if (database.value !== "none") env.push("      DATABASE_URL: ${db.url}");
    if (cache.value) env.push("      REDIS_URL: ${cache.redisUrl}");
    if (observability.value) {
      env.push("      OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}");
      env.push("      OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}");
    }
    if (email.value) {
      env.push("      MAIL_API_KEY: ${mail.apiKey}");
      env.push("      MAIL_FROM: ${mail.from}");
    }
    if (env.length) lines.push("    env:", ...env);
  }
  if (database.value !== "none") {
    lines.push("  db:");
    lines.push("    layer: database");
    lines.push(`    engine: ${database.value}`);
  }
  if (cache.value) {
    lines.push("  cache:");
    lines.push("    layer: database");
    lines.push("    engine: redis");
  }
  if (storage.value) {
    lines.push("  files:");
    lines.push("    layer: storage");
  }
  if (queue.value) {
    lines.push("  jobs:");
    lines.push("    layer: queue");
  }
  if (observability.value) {
    lines.push("  obs:");
    lines.push("    layer: observability");
  }
  if (email.value) {
    lines.push("  mail:");
    lines.push("    layer: email");
  }
  if (lines[lines.length - 1] === "components:") {
    lines.push("  db: { layer: database, engine: postgres }");
  }
  lines.push("");
  return lines.join("\n");
});

const registeredSet = computed(() => {
  const s = new Set<string>();
  for (const m of metas) {
    if (excluded.value.has(m.id)) continue;
    if (noCardOnly.value && m.spend?.canCharge) continue;
    s.add(m.id);
  }
  return s;
});

const computedPlan = computed(() => {
  const stack = parseStack(yamlText.value);
  const res = plan({
    stack,
    adapters: metas,
    registered: registeredSet.value,
  });
  const warnings = freeTierWarnings(stack, res.placements, metas);
  const capacity = analyzeCapacity({ stack, placements: res.placements, adapters: metas });
  return { stack, res, warnings, capacity };
});

const usedProviders = computed(() => [...new Set(computedPlan.value.res.placements.map((p) => p.provider))]);

const displayName = (id: string) => metas.find((m) => m.id === id)?.displayName ?? id;
const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));

async function copyYaml() {
  try {
    await navigator.clipboard.writeText(yamlText.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1800);
  } catch {
    // clipboard unavailable
  }
}

const t = computed(() =>
  props.lang === "ko"
    ? {
        presets: "빠른 프리셋",
        pSaas: "풀스택 (React + Node + Postgres)",
        pEdge: "엣지 앱 (Vite + Worker + D1 + R2 + Queue)",
        pDocker: "Docker 백엔드 + Postgres + Redis + Grafana",
        pDb: "DB만 (Postgres)",
        usage: "용도",
        personal: "개인 (personal)",
        commercial: "상업용 (commercial)",
        region: "주 사용자 지역",
        noCard: "과금 가능 서비스 제외 (카드 불필요)",
        components: "스택 구성",
        frontend: "프론트엔드",
        backend: "백엔드",
        database: "데이터베이스",
        extras: "추가 레이어",
        providers: "허용 프로바이더 (클릭하여 제외/포함)",
        placement: "배치 결과 ($0/월)",
        unplaced: "배치 불가",
        score: "점수",
        alternatives: "대안",
        warnings: "무료 플랜 동작 주의사항",
        limits: "주요 무료 한도 (컴포넌트별)",
        yaml: "생성된 stack.yaml",
        copy: "복사",
        copied: "복사됨!",
        next: "터미널에서 바로 배포하기",
        none: "없음",
      }
    : {
        presets: "Presets",
        pSaas: "Full-stack (React + Node + Postgres)",
        pEdge: "Edge App (Vite + Worker + D1 + R2 + Queue)",
        pDocker: "Docker Backend + Postgres + Redis + Grafana",
        pDb: "Database only (Postgres)",
        usage: "Usage",
        personal: "Personal",
        commercial: "Commercial",
        region: "Region hint",
        noCard: "Exclude billable providers (no card)",
        components: "Components",
        frontend: "Frontend",
        backend: "Backend",
        database: "Database",
        extras: "Extra layers",
        providers: "Eligible providers (click to toggle)",
        placement: "Placement ($0/month)",
        unplaced: "Could not place",
        score: "score",
        alternatives: "alternatives",
        warnings: "Free-plan behaviour notes",
        limits: "Declared free-tier limits",
        yaml: "Generated stack.yaml",
        copy: "Copy",
        copied: "Copied!",
        next: "Run it from your terminal",
        none: "None",
      },
);
</script>

<template>
  <div class="fw-planner">
    <div class="fw-presets">
      <span class="fw-label">{{ t.presets }}:</span>
      <button type="button" class="fw-chip" @click="applyPreset('saas')">{{ t.pSaas }}</button>
      <button type="button" class="fw-chip" @click="applyPreset('edge')">{{ t.pEdge }}</button>
      <button type="button" class="fw-chip" @click="applyPreset('docker')">{{ t.pDocker }}</button>
      <button type="button" class="fw-chip" @click="applyPreset('db')">{{ t.pDb }}</button>
    </div>

    <div class="fw-grid">
      <div class="fw-panel">
        <div class="fw-row">
          <label>
            <span class="fw-label">{{ t.usage }}</span>
            <select v-model="usage">
              <option value="personal">{{ t.personal }}</option>
              <option value="commercial">{{ t.commercial }}</option>
            </select>
          </label>
          <label>
            <span class="fw-label">{{ t.region }}</span>
            <select v-model="regionHint">
              <option value="ap-northeast">ap-northeast (Seoul / Tokyo)</option>
              <option value="us-east">us-east (Virginia)</option>
              <option value="us-west">us-west (Oregon)</option>
              <option value="eu-central">eu-central (Frankfurt)</option>
            </select>
          </label>
        </div>

        <label class="fw-check">
          <input v-model="noCardOnly" type="checkbox" />
          <span>{{ t.noCard }}</span>
        </label>

        <div class="fw-row">
          <label>
            <span class="fw-label">{{ t.frontend }}</span>
            <select v-model="frontend">
              <option value="none">{{ t.none }}</option>
              <option value="spa">Static / SPA (Vite, React, Vue…)</option>
            </select>
          </label>
          <label>
            <span class="fw-label">{{ t.backend }}</span>
            <select v-model="backend">
              <option value="none">{{ t.none }}</option>
              <option value="node-edge">Edge Worker (TS/JS)</option>
              <option value="node">Node.js (Express/Fastify)</option>
              <option value="python">Python (FastAPI/Flask/Django)</option>
              <option value="docker">Docker (Spring Boot/Go/SSR)</option>
            </select>
          </label>
          <label>
            <span class="fw-label">{{ t.database }}</span>
            <select v-model="database">
              <option value="none">{{ t.none }}</option>
              <option value="postgres">PostgreSQL</option>
              <option value="mysql">MySQL</option>
              <option value="sqlite">SQLite</option>
              <option value="mongodb">MongoDB</option>
            </select>
          </label>
        </div>

        <div class="fw-extras">
          <span class="fw-label">{{ t.extras }}</span>
          <div class="fw-toggles">
            <label class="fw-check"><input v-model="cache" type="checkbox" /> Redis</label>
            <label class="fw-check"><input v-model="storage" type="checkbox" /> Storage</label>
            <label class="fw-check"><input v-model="queue" type="checkbox" /> Queue</label>
            <label class="fw-check"><input v-model="observability" type="checkbox" /> Observability (OTLP)</label>
            <label class="fw-check"><input v-model="email" type="checkbox" /> Email (Resend / Brevo)</label>
          </div>
        </div>

        <div class="fw-providers-box">
          <span class="fw-label">{{ t.providers }}</span>
          <div class="fw-pills">
            <button
              v-for="m in metas"
              :key="m.id"
              type="button"
              class="fw-pill"
              :class="{ off: !registeredSet.has(m.id) }"
              :title="m.tos.commercialAllowed ? 'Commercial OK' : 'Non-commercial only'"
              @click="toggleProvider(m.id)"
            >
              {{ m.displayName }}
            </button>
          </div>
        </div>
      </div>

      <div class="fw-panel">
        <h3 class="fw-h">{{ t.placement }}</h3>
        <div class="fw-cards">
          <div v-for="p in computedPlan.res.placements" :key="p.component" class="fw-card">
            <div class="fw-card-head">
              <strong>{{ p.component }}</strong>
              <span class="fw-badge">{{ p.layer }}</span>
              <span class="fw-arrow">→</span>
              <strong class="fw-prov">{{ displayName(p.provider) }}</strong>
              <span class="fw-score">{{ t.score }} {{ p.score.toFixed(2) }}</span>
            </div>
            <div v-if="p.alternatives.length" class="fw-alt">
              {{ t.alternatives }}: {{ p.alternatives.map((a) => `${displayName(a.provider)} (${a.score.toFixed(2)})`).join(", ") }}
            </div>
          </div>
        </div>

        <div v-if="computedPlan.res.unplaced.length" class="fw-unplaced">
          <strong>{{ t.unplaced }}:</strong>
          <ul>
            <li v-for="u in computedPlan.res.unplaced" :key="u.component">
              <code>{{ u.component }}</code> ({{ u.layer }}):
              {{ u.rejected.slice(0, 3).map((r) => `${displayName(r.provider)}: ${r.reason}`).join(" · ") }}
            </li>
          </ul>
        </div>

        <div v-if="computedPlan.warnings.length" class="fw-warn-box">
          <strong>{{ t.warnings }}</strong>
          <ul>
            <li v-for="(w, i) in computedPlan.warnings" :key="i">
              <code>{{ w.component }}</code>: {{ w.message }}
            </li>
          </ul>
        </div>

        <details v-if="computedPlan.capacity.bottlenecks.length" class="fw-limits">
          <summary>{{ t.limits }} ({{ computedPlan.capacity.bottlenecks.length }})</summary>
          <table>
            <thead>
              <tr>
                <th>Component</th>
                <th>Provider</th>
                <th>Quota</th>
                <th>Free Limit</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in computedPlan.capacity.bottlenecks" :key="`${b.component}-${b.quotaKey}`">
                <td><code>{{ b.component }}</code></td>
                <td>{{ b.providerName }}</td>
                <td><code>{{ b.quotaKey }}</code></td>
                <td>{{ fmt(b.limit) }} {{ b.unit }}{{ b.period === "none" ? "" : ` / ${b.period}` }}</td>
              </tr>
            </tbody>
          </table>
        </details>
      </div>
    </div>

    <div class="fw-output">
      <div class="fw-out-head">
        <h3 class="fw-h">{{ t.yaml }}</h3>
        <button type="button" class="fw-copy" @click="copyYaml">{{ copied ? t.copied : t.copy }}</button>
      </div>
      <pre class="fw-pre"><code>{{ yamlText }}</code></pre>
      <p class="fw-next-title">{{ t.next }}</p>
      <pre class="fw-pre"><code>npx freeweave init --accept-tos
{{ usedProviders.map((p) => `npx freeweave keys add ${p}`).join("\n") }}
npx freeweave up</code></pre>
    </div>
  </div>
</template>

<style scoped>
.fw-planner { display: flex; flex-direction: column; gap: 1rem; margin: 1rem 0 2rem; }
.fw-presets { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.fw-chip { border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); border-radius: 999px; padding: 0.3rem 0.8rem; font-size: 0.85rem; cursor: pointer; }
.fw-chip:hover { border-color: var(--vp-c-brand-1); color: var(--vp-c-brand-1); }
.fw-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
@media (max-width: 860px) { .fw-grid { grid-template-columns: 1fr; } }
.fw-panel { border: 1px solid var(--vp-c-divider); border-radius: 10px; padding: 1rem; background: var(--vp-c-bg-soft); display: flex; flex-direction: column; gap: 0.85rem; }
.fw-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.7rem; }
.fw-label { display: block; font-size: 0.78rem; font-weight: 600; color: var(--vp-c-text-2); margin-bottom: 0.25rem; }
select { width: 100%; padding: 0.4rem 0.5rem; border-radius: 6px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg); color: var(--vp-c-text-1); font-size: 0.88rem; }
.fw-check { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.88rem; cursor: pointer; }
.fw-toggles { display: flex; flex-wrap: wrap; gap: 0.85rem; }
.fw-pills { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.fw-pill { border: 1px solid var(--vp-c-brand-1); background: var(--vp-c-brand-soft); color: var(--vp-c-brand-1); border-radius: 6px; padding: 0.2rem 0.55rem; font-size: 0.78rem; cursor: pointer; }
.fw-pill.off { border-color: var(--vp-c-divider); background: transparent; color: var(--vp-c-text-3); text-decoration: line-through; }
.fw-h { margin: 0; font-size: 1rem; }
.fw-cards { display: flex; flex-direction: column; gap: 0.5rem; }
.fw-card { border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg); border-radius: 8px; padding: 0.6rem 0.75rem; }
.fw-card-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; font-size: 0.9rem; }
.fw-badge { font-size: 0.72rem; padding: 0.1rem 0.45rem; border-radius: 4px; background: var(--vp-c-bg-soft); color: var(--vp-c-text-2); }
.fw-prov { color: var(--vp-c-brand-1); }
.fw-score { margin-left: auto; font-size: 0.78rem; color: var(--vp-c-text-2); font-family: var(--vp-font-family-mono); }
.fw-alt { font-size: 0.78rem; color: var(--vp-c-text-2); margin-top: 0.25rem; }
.fw-unplaced { border: 1px solid var(--vp-c-danger-1); border-radius: 8px; padding: 0.6rem 0.75rem; font-size: 0.85rem; background: var(--vp-c-danger-soft); }
.fw-warn-box { border: 1px solid var(--vp-c-warning-1); border-radius: 8px; padding: 0.6rem 0.75rem; font-size: 0.84rem; background: var(--vp-c-warning-soft); }
.fw-warn-box ul, .fw-unplaced ul { margin: 0.35rem 0 0; padding-left: 1.1rem; }
.fw-limits { font-size: 0.84rem; }
.fw-limits summary { cursor: pointer; font-weight: 600; }
.fw-limits table { width: 100%; margin-top: 0.5rem; font-size: 0.8rem; }
.fw-output { border: 1px solid var(--vp-c-divider); border-radius: 10px; padding: 1rem; background: var(--vp-c-bg-soft); }
.fw-out-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; }
.fw-copy { border: 1px solid var(--vp-c-brand-1); background: var(--vp-c-brand-1); color: #fff; border-radius: 6px; padding: 0.25rem 0.75rem; font-size: 0.82rem; cursor: pointer; }
.fw-pre { margin: 0; padding: 0.75rem; border-radius: 8px; background: var(--vp-code-block-bg); overflow-x: auto; font-size: 0.84rem; line-height: 1.45; }
.fw-next-title { margin: 0.85rem 0 0.35rem; font-size: 0.84rem; font-weight: 600; color: var(--vp-c-text-2); }
</style>
