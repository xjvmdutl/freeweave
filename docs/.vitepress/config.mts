import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type HeadConfig } from "vitepress";

const repo = "https://github.com/xjvmdutl/freeweave";
const site = "https://xjvmdutl.github.io/freeweave/";
const description = "Combine free tiers across clouds into one stack, with each provider's terms enforced in code.";


/** Plain text of a markdown fragment, for structured data. */
const plain = (md: string): string =>
  md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** FAQPage structured data from a FAQ page: each `## question` and the text under it. */
function faqSchema(relativePath: string): object {
  const md = readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), "utf8");
  const mainEntity = md
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const [q, ...rest] = block.split("\n");
      return { "@type": "Question", name: q.trim(), acceptedAnswer: { "@type": "Answer", text: plain(rest.join("\n")) } };
    });
  return { "@context": "https://schema.org", "@type": "FAQPage", mainEntity };
}

const software = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "FreeWeave",
  description,
  url: site,
  applicationCategory: "DeveloperApplication",
  operatingSystem: "macOS, Linux, Windows (Node.js 20+)",
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  license: "https://opensource.org/licenses/MIT",
  downloadUrl: "https://www.npmjs.com/package/freeweave",
  softwareHelp: `${site}guide/getting-started`,
  sameAs: [repo, "https://www.npmjs.com/package/freeweave"],
};

const ld = (data: object): HeadConfig => ["script", { type: "application/ld+json" }, JSON.stringify(data)];

const guide = (prefix: string, t: Record<string, string>) => [
  {
    text: t.start,
    items: [
      { text: t.gettingStarted, link: `${prefix}/guide/getting-started` },
      { text: t.planner, link: `${prefix}/planner` },
      { text: t.stack, link: `${prefix}/guide/stack-yaml` },
      { text: t.commands, link: `${prefix}/guide/commands` },
      { text: t.dashboard, link: `${prefix}/guide/dashboard` },
      { text: t.fullStack, link: `${prefix}/guide/free-full-stack` },
      { text: t.freeDb, link: `${prefix}/guide/free-database` },
      { text: t.faq, link: `${prefix}/guide/faq` },
      { text: t.comparison, link: `${prefix}/guide/comparison` },
      { text: t.limits, link: `${prefix}/free-tier-limits` },
    ],
  },
  {
    text: t.how,
    items: [
      { text: t.compliance, link: `${prefix}/guide/compliance` },
      { text: t.spend, link: `${prefix}/guide/spend-guards` },
      { text: t.placement, link: `${prefix}/guide/placement` },
      { text: t.mcp, link: `${prefix}/guide/mcp` },
      { text: t.mesh, link: `${prefix}/guide/mesh` },
      { text: t.secrets, link: `${prefix}/guide/secrets` },
    ],
  },
  {
    text: t.adapters,
    items: [
      { text: t.overview, link: `${prefix}/adapters/` },
      { text: "Cloudflare", link: `${prefix}/adapters/cloudflare` },
      { text: "Supabase", link: `${prefix}/adapters/supabase` },
      { text: "Neon", link: `${prefix}/adapters/neon` },
      { text: "MongoDB Atlas", link: `${prefix}/adapters/atlas` },
      { text: "Render", link: `${prefix}/adapters/render` },
      { text: "Google Cloud Run", link: `${prefix}/adapters/cloudrun` },
      { text: "Turso", link: `${prefix}/adapters/turso` },
      { text: "Upstash", link: `${prefix}/adapters/upstash` },
      { text: "Grafana Cloud", link: `${prefix}/adapters/grafana` },
      { text: "Backblaze B2", link: `${prefix}/adapters/b2` },
      { text: "TiDB Cloud", link: `${prefix}/adapters/tidb` },
      { text: "Vercel", link: `${prefix}/adapters/vercel` },
      { text: "Netlify", link: `${prefix}/adapters/netlify` },
      { text: "Resend", link: `${prefix}/adapters/resend` },
      { text: "Brevo", link: `${prefix}/adapters/brevo` },
      { text: t.writing, link: `${prefix}/guide/writing-an-adapter` },
    ],
  },
];

const en = { start: "Start", gettingStarted: "Getting started", planner: "Stack Planner (browser)", stack: "stack.yaml", commands: "Commands", dashboard: "Dashboard", fullStack: "Free full-stack app (no card)", freeDb: "Free database (no card)", faq: "FAQ", comparison: "Comparison", limits: "Free tier limits compared", how: "How it works", compliance: "Compliance", spend: "Spend guards", placement: "Placement", mcp: "Claude Code (MCP)", mesh: "Private wiring (mesh)", secrets: "Secrets", adapters: "Adapters", overview: "Overview", writing: "Writing an adapter" };
const ko = { start: "시작하기", gettingStarted: "빠르게 시작하기", planner: "스택 플래너 (브라우저)", stack: "stack.yaml", commands: "명령어", dashboard: "대시보드", fullStack: "카드 없이 풀스택 무료 배포", freeDb: "카드 없이 무료 DB", faq: "자주 묻는 질문", comparison: "비교", limits: "무료 플랜 한도 비교", how: "동작 원리", compliance: "약관 준수", spend: "과금 방지 장치", placement: "배치", mcp: "Claude Code (MCP)", mesh: "내부 연결 (mesh)", secrets: "시크릿", adapters: "어댑터", overview: "개요", writing: "어댑터 만들기" };

export default defineConfig({
  title: "FreeWeave",
  description,
  // Served from GitHub Pages at /freeweave/; set DOCS_BASE=/ for a custom domain.
  base: process.env.DOCS_BASE ?? "/freeweave/",
  cleanUrls: true,
  sitemap: { hostname: site },
  lastUpdated: true,
  srcExclude: ["README.md", "scripts/**"],
  head: [
    ["meta", { name: "theme-color", content: "#0f766e" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: "/freeweave/logo.svg" }],
    // Link previews (Slack, X, Discord, KakaoTalk…): og.png is rendered from scripts/og.html by `pnpm og`.
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "FreeWeave" }],
    ["meta", { property: "og:image", content: `${site}og.png` }],
    ["meta", { property: "og:image:width", content: "1200" }],
    ["meta", { property: "og:image:height", content: "630" }],
    ["meta", { property: "og:image:alt", content: "FreeWeave: one stack across thirteen cloud free tiers, with each provider's terms enforced in code" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "twitter:image", content: `${site}og.png` }],
    ["link", { rel: "alternate", type: "text/plain", title: "llms.txt", href: "/freeweave/llms.txt" }],
  ],
  // Per page: canonical URL, its English/Korean twin, link-preview title, and structured data for search engines.
  transformHead({ pageData }) {
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "");
    const url = site + path;
    const en = path.replace(/^ko\//, "").replace(/^ko$/, "");
    const head: HeadConfig[] = [
      ["link", { rel: "canonical", href: url }],
      ["link", { rel: "alternate", hreflang: "en", href: site + en }],
      ["link", { rel: "alternate", hreflang: "ko", href: `${site}ko/${en}` }],
      ["meta", { property: "og:url", content: url }],
      ["meta", { property: "og:title", content: pageData.title && pageData.title !== "FreeWeave" ? `${pageData.title} | FreeWeave` : "FreeWeave: your cloud stack, $0/month" }],
      ["meta", { property: "og:description", content: pageData.description || description }],
    ];
    if (path === "" || path === "ko/") head.push(ld(software));
    if (/(^|\/)guide\/faq$/.test(path)) head.push(ld(faqSchema(pageData.relativePath)));
    return head;
  },
  themeConfig: {
    logo: "/logo.svg",
    socialLinks: [{ icon: "github", link: repo }],
    search: { provider: "local" },
    editLink: { pattern: `${repo}/edit/main/docs/:path` },
  },
  locales: {
    root: {
      label: "English",
      lang: "en",
      themeConfig: {
        nav: [
          { text: "Planner", link: "/planner" },
          { text: "Guide", link: "/guide/getting-started" },
          { text: "Adapters", link: "/adapters/" },
          { text: "Changelog", link: `${repo}/blob/main/CHANGELOG.md` },
        ],
        sidebar: guide("", en),
      },
    },
    ko: {
      label: "한국어",
      lang: "ko",
      link: "/ko/",
      themeConfig: {
        nav: [
          { text: "플래너", link: "/ko/planner" },
          { text: "가이드", link: "/ko/guide/getting-started" },
          { text: "어댑터", link: "/ko/adapters/" },
          { text: "변경 기록", link: `${repo}/blob/main/CHANGELOG.md` },
        ],
        sidebar: guide("/ko", ko),
        outline: { label: "이 페이지" },
        docFooter: { prev: "이전", next: "다음" },
        lastUpdated: { text: "마지막 수정" },
        editLink: { pattern: `${repo}/edit/main/docs/:path`, text: "GitHub에서 고치기" },
      },
    },
  },
});
