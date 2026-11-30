import fs from "node:fs";
import path from "node:path";
import { DEFAULT_GSC_SITE_URL, SITE_URL, SITEMAP_URL } from "./lib/config.mjs";
import { loadEnv } from "./lib/env.mjs";
import { getGoogleAccessToken } from "./lib/google-auth.mjs";

function parseArgs(argv) {
  const opts = {
    liveSitemap: argv.includes("--live-sitemap"),
    concurrency: 5,
    limit: 0,
    out: null,
  };

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--concurrency" && argv[i + 1]) {
      opts.concurrency = Math.max(1, Math.min(10, Number.parseInt(argv[++i], 10) || 5));
    } else if (argv[i] === "--limit" && argv[i + 1]) {
      opts.limit = Math.max(1, Number.parseInt(argv[++i], 10) || 0);
    } else if (argv[i] === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    }
  }
  return opts;
}

function extractXmlLocs(xml) {
  return [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1].trim()).filter(Boolean);
}

async function loadTargetUrls(rootDir, liveSitemap) {
  if (liveSitemap) {
    const indexRes = await fetch(SITEMAP_URL);
    if (!indexRes.ok) {
      throw new Error(`無法讀取線上 Sitemap (${indexRes.status}): ${SITEMAP_URL}`);
    }
    const indexXml = await indexRes.text();
    const childSitemaps = extractXmlLocs(indexXml);

    if (indexXml.includes("<sitemapindex")) {
      const urls = new Set();
      for (const smUrl of childSitemaps) {
        const smRes = await fetch(smUrl);
        if (!smRes.ok) {
          throw new Error(`無法讀取子 Sitemap (${smRes.status}): ${smUrl}`);
        }
        for (const loc of extractXmlLocs(await smRes.text())) {
          urls.add(loc);
        }
      }
      return Array.from(urls);
    }
    return childSitemaps;
  }

  const localSitemap = path.join(rootDir, "dist", "sitemap-0.xml");
  if (!fs.existsSync(localSitemap)) {
    throw new Error("找不到 dist/sitemap-0.xml，請先執行 pnpm run build 或改用 --live-sitemap");
  }
  return extractXmlLocs(fs.readFileSync(localSitemap, "utf8"));
}

function classifyUrlType(fullUrl) {
  const pathname = fullUrl.startsWith(SITE_URL) ? fullUrl.slice(SITE_URL.length) || "/" : fullUrl;
  if (pathname.startsWith("/post/")) return "post";
  if (pathname.startsWith("/tags/")) return "tags";
  if (pathname.startsWith("/categories/")) return "categories";
  if (pathname.startsWith("/series/")) return "series";
  if (pathname.startsWith("/projects/")) return "projects";
  return "other";
}

function shortPath(fullUrl) {
  const raw = fullUrl.startsWith(SITE_URL) ? fullUrl.slice(SITE_URL.length) || "/" : fullUrl;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function inspectUrlWithRetry(token, siteUrl, url) {
  const endpoint = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
  const body = JSON.stringify({
    inspectionUrl: url,
    siteUrl,
    languageCode: "zh-TW",
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body,
    });

    if (res.status === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }

    const data = await res.json();
    if (!res.ok) {
      return {
        url,
        type: classifyUrlType(url),
        verdict: data.error?.status || `HTTP_${res.status}`,
        coverageState: data.error?.message || `HTTP ${res.status}`,
        lastCrawlTime: null,
        googleCanonical: null,
        userCanonical: null,
      };
    }

    const idx = data.inspectionResult?.indexStatusResult || {};
    return {
      url,
      type: classifyUrlType(url),
      verdict: idx.verdict || "UNKNOWN",
      coverageState: idx.coverageState || "未知狀態",
      lastCrawlTime: idx.lastCrawlTime || null,
      googleCanonical: idx.googleCanonical || null,
      userCanonical: idx.userCanonical || null,
    };
  }
}

function renderReport({ generatedAt, siteUrl, sourceLabel, results }) {
  const indexed = results.filter((r) => r.verdict === "PASS");
  const notIndexed = results.filter((r) => r.verdict !== "PASS");

  const byState = new Map();
  for (const r of results) {
    const list = byState.get(r.coverageState) || [];
    list.push(r);
    byState.set(r.coverageState, list);
  }

  const byType = new Map();
  for (const r of results) {
    const stat = byType.get(r.type) || { total: 0, indexed: 0, notIndexed: 0 };
    stat.total++;
    if (r.verdict === "PASS") stat.indexed++;
    else stat.notIndexed++;
    byType.set(r.type, stat);
  }

  const lines = [];
  lines.push("# Google Search Console 全站索引診斷報告");
  lines.push("");
  lines.push(`- **檢測時間**：${generatedAt}`);
  lines.push(`- **GSC 資源**：\`${siteUrl}\``);
  lines.push(`- **URL 來源**：${sourceLabel}`);
  lines.push(`- **檢查總數**：${results.length} 頁（✅ 已編入索引：${indexed.length} 頁｜⚠️ 未編入索引／異常：${notIndexed.length} 頁）`);
  lines.push("");
  lines.push("> **API 邊界說明**：本報告透過 GSC URL Inspection API 逐一檢驗 Sitemap 內的所有 URL。若網站曾存在「已刪除且不在目前 Sitemap 中」的歷史 URL、外部帶參數錯誤連結或 404/轉址紀錄，該類項目僅會彙整於 Google Search Console 網頁後台的「網頁未編入索引」報表中，無法由 API 主動列舉。");
  lines.push("");

  lines.push("## 1. 依索引狀態統計");
  lines.push("");
  lines.push("| 索引狀態 (`coverageState`) | 頁數 | 占比 |");
  lines.push("| :--- | ---: | ---: |");
  const sortedStates = [...byState.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [state, list] of sortedStates) {
    const pct = results.length ? ((list.length / results.length) * 100).toFixed(1) : "0.0";
    lines.push(`| ${state} | ${list.length} | ${pct}% |`);
  }
  lines.push("");

  lines.push("## 2. 依頁面類型統計");
  lines.push("");
  lines.push("| 頁面類型 | 檢查總數 | 已編入索引 | 未編入索引 |");
  lines.push("| :--- | ---: | ---: | ---: |");
  for (const [type, stat] of byType) {
    lines.push(`| \`${type}\` | ${stat.total} | ${stat.indexed} | ${stat.notIndexed} |`);
  }
  lines.push("");

  lines.push("## 3. 未編入索引／異常頁面明細");
  lines.push("");
  if (notIndexed.length === 0) {
    lines.push("🎉 Sitemap 內所有頁面均已成功編入 Google 索引！");
  } else {
    lines.push("| 類型 | 狀態 (`coverageState`) | 路徑 | 最後檢索 | Canonical 備註 |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const item of notIndexed) {
      const crawl = item.lastCrawlTime ? item.lastCrawlTime.slice(0, 10) : "-";
      let canonicalNote = "-";
      if (item.googleCanonical && item.googleCanonical !== item.url) {
        canonicalNote = `Google 選用：\`${shortPath(item.googleCanonical)}\``;
      }
      lines.push(
        `| \`${item.type}\` | ${item.coverageState} | \`${shortPath(item.url)}\` | ${crawl} | ${canonicalNote} |`
      );
    }
  }
  lines.push("");

  return {
    markdown: lines.join("\n"),
    summary: {
      total: results.length,
      indexedCount: indexed.length,
      notIndexedCount: notIndexed.length,
      stateBreakdown: sortedStates.map(([state, list]) => ({ state, count: list.length })),
      typeBreakdown: Object.fromEntries(byType),
    },
  };
}

async function main() {
  const rootDir = process.cwd();
  loadEnv(rootDir);

  const opts = parseArgs(process.argv.slice(2));
  const token = await getGoogleAccessToken(
    ["https://www.googleapis.com/auth/webmasters.readonly"],
    rootDir
  );
  if (!token) {
    throw new Error(
      "未設定 Google Service Account（GOOGLE_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS）"
    );
  }

  const siteUrl = (process.env.GSC_SITE_URL || DEFAULT_GSC_SITE_URL).trim();
  let urls = await loadTargetUrls(rootDir, opts.liveSitemap);
  if (opts.limit > 0) {
    urls = urls.slice(0, opts.limit);
  }

  const results = new Array(urls.length);
  let cursor = 0;

  async function worker() {
    while (cursor < urls.length) {
      const idx = cursor++;
      results[idx] = await inspectUrlWithRetry(token, siteUrl, urls[idx]);
    }
  }

  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  const { markdown, summary } = renderReport({
    generatedAt: new Date().toISOString(),
    siteUrl,
    sourceLabel: opts.liveSitemap ? SITEMAP_URL : "dist/sitemap-0.xml",
    results,
  });

  if (opts.out) {
    const outPath = path.isAbsolute(opts.out) ? opts.out : path.resolve(rootDir, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, markdown, "utf8");
    console.log(`✅ 全站索引診斷報告已寫入：${outPath}`);
    console.log(
      `📊 檢查 ${summary.total} 頁：✅ 已索引 ${summary.indexedCount} 頁｜⚠️ 未索引 ${summary.notIndexedCount} 頁`
    );
    for (const s of summary.stateBreakdown) {
      console.log(`  • ${s.state}: ${s.count}`);
    }
  } else {
    console.log(markdown);
  }
}

main().catch((err) => {
  console.error(`❌ 索引診斷失敗：${err.message}`);
  process.exit(1);
});
