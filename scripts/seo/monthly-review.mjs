import fs from "node:fs";
import path from "node:path";
import { runAudit } from "./audit.mjs";
import { AI_REFERRAL_REGEX, DEFAULT_GSC_SITE_URL, SITE_URL } from "./lib/config.mjs";
import { loadEnv } from "./lib/env.mjs";
import { getGoogleAccessToken } from "./lib/google-auth.mjs";
import { loadBlogPosts } from "./lib/posts.mjs";

function parseArgs(argv) {
  const opts = {
    sourceOnly: argv.includes("--source-only"),
    live: argv.includes("--live"),
    skipPsi: argv.includes("--skip-psi"),
    days: 28,
    out: null,
  };

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--days" && argv[i + 1]) {
      opts.days = Math.max(7, Number.parseInt(argv[++i], 10) || 28);
    } else if (argv[i] === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    }
  }
  return opts;
}

function formatDateYmd(date) {
  return date.toISOString().slice(0, 10);
}

function shiftDate(baseDate, deltaDays) {
  const copy = new Date(baseDate.valueOf());
  copy.setUTCDate(copy.getUTCDate() + deltaDays);
  return copy;
}

function formatPctDelta(current, previous) {
  if (!previous) return current > 0 ? "+100%" : "0%";
  const pct = ((current - previous) / previous) * 100;
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function shortenUrl(fullUrl) {
  return fullUrl.startsWith(SITE_URL) ? fullUrl.slice(SITE_URL.length) || "/" : fullUrl;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function querySearchAnalytics(token, siteUrl, startDate, endDate, dimensions, rowLimit = 250) {
  const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
    siteUrl
  )}/searchAnalytics/query`;

  const body = {
    startDate,
    endDate,
    dimensions,
    rowLimit,
    dataState: "final",
  };

  const data = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  return data.rows || [];
}

async function collectGscData(rootDir, days) {
  const token = await getGoogleAccessToken(
    ["https://www.googleapis.com/auth/webmasters.readonly"],
    rootDir
  );
  if (!token) {
    return {
      available: false,
      reason: "未設定 GOOGLE_SERVICE_ACCOUNT_JSON 或 GOOGLE_APPLICATION_CREDENTIALS",
    };
  }

  const siteUrl = (process.env.GSC_SITE_URL || DEFAULT_GSC_SITE_URL).trim();
  // GSC final data typically lags ~3 days
  const endCur = shiftDate(new Date(), -3);
  const startCur = shiftDate(endCur, -(days - 1));
  const endPrev = shiftDate(startCur, -1);
  const startPrev = shiftDate(endPrev, -(days - 1));

  const [curPages, prevPages, curQueries] = await Promise.all([
    querySearchAnalytics(token, siteUrl, formatDateYmd(startCur), formatDateYmd(endCur), ["page"]),
    querySearchAnalytics(token, siteUrl, formatDateYmd(startPrev), formatDateYmd(endPrev), ["page"]),
    querySearchAnalytics(
      token,
      siteUrl,
      formatDateYmd(startCur),
      formatDateYmd(endCur),
      ["query"],
      100
    ),
  ]);

  const sumMetrics = (rows) =>
    rows.reduce(
      (acc, r) => {
        acc.clicks += r.clicks || 0;
        acc.impressions += r.impressions || 0;
        return acc;
      },
      { clicks: 0, impressions: 0 }
    );

  const curTotals = sumMetrics(curPages);
  const prevTotals = sumMetrics(prevPages);
  curTotals.ctr = curTotals.impressions ? curTotals.clicks / curTotals.impressions : 0;
  prevTotals.ctr = prevTotals.impressions ? prevTotals.clicks / prevTotals.impressions : 0;

  const prevPageMap = new Map(prevPages.map((r) => [r.keys[0], r]));

  const lowCtr = curPages
    .filter((r) => r.impressions >= 100 && r.ctr < 0.03 && r.position <= 15)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  const strikingDistance = curPages
    .filter((r) => r.position >= 8 && r.position <= 20 && r.impressions >= 30)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  const decayPages = curPages
    .map((r) => {
      const prev = prevPageMap.get(r.keys[0]);
      if (!prev || prev.clicks < 5) return null;
      const diff = prev.clicks - r.clicks;
      const dropRate = diff / prev.clicks;
      if (dropRate >= 0.3 && diff >= 5) {
        return {
          url: r.keys[0],
          prevClicks: prev.clicks,
          curClicks: r.clicks,
          diff,
          dropRate,
        };
      }
      return null;
    })
    .filter(Boolean)
    .sort((a, b) => b.diff - a.diff)
    .slice(0, 10);

  // Inspect up to 15 most recent/updated blog posts
  const recentPosts = loadBlogPosts(rootDir, SITE_URL)
    .sort((a, b) => {
      const da = new Date(a.lastmod || a.date || 0).valueOf();
      const db = new Date(b.lastmod || b.date || 0).valueOf();
      return db - da;
    })
    .slice(0, 15);

  const inspectionIssues = [];
  let inspectedCount = 0;
  for (const post of recentPosts) {
    try {
      const res = await fetchJson("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          inspectionUrl: post.url,
          siteUrl,
          languageCode: "zh-TW",
        }),
      });
      inspectedCount++;
      const idx = res.inspectionResult?.indexStatusResult;
      if (idx && idx.verdict !== "PASS") {
        inspectionIssues.push({
          url: post.url,
          title: post.title,
          verdict: idx.verdict,
          coverageState: idx.coverageState || "未知",
        });
      }
    } catch (err) {
      inspectionIssues.push({
        url: post.url,
        title: post.title,
        verdict: "ERROR",
        coverageState: err.message,
      });
    }
  }

  return {
    available: true,
    siteUrl,
    range: `${formatDateYmd(startCur)} ~ ${formatDateYmd(endCur)}`,
    prevRange: `${formatDateYmd(startPrev)} ~ ${formatDateYmd(endPrev)}`,
    curTotals,
    prevTotals,
    topPages: curPages.slice(0, 10),
    topQueries: curQueries.slice(0, 15),
    lowCtr,
    strikingDistance,
    decayPages,
    inspectedCount,
    inspectionIssues,
  };
}

async function runGa4Report(token, propertyId, body) {
  const endpoint = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`;
  return fetchJson(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function collectGa4Data(rootDir, days) {
  const propertyId = process.env.GA4_PROPERTY_ID?.trim();
  if (!propertyId) {
    return {
      available: false,
      reason: "未設定 GA4_PROPERTY_ID（請填寫 GA4 數字 Property ID，非 G- 追蹤碼）",
    };
  }

  const token = await getGoogleAccessToken(
    ["https://www.googleapis.com/auth/analytics.readonly"],
    rootDir
  );
  if (!token) {
    return {
      available: false,
      reason: "未設定 GOOGLE_SERVICE_ACCOUNT_JSON 或 GOOGLE_APPLICATION_CREDENTIALS",
    };
  }

  const curRange = { startDate: `${days}daysAgo`, endDate: "yesterday" };
  const prevRange = { startDate: `${days * 2}daysAgo`, endDate: `${days + 1}daysAgo` };

  const [overviewReport, aiReport, eventsReport] = await Promise.all([
    runGa4Report(token, propertyId, {
      dateRanges: [curRange, prevRange],
      metrics: [
        { name: "sessions" },
        { name: "screenPageViews" },
        { name: "engagementRate" },
      ],
    }),
    runGa4Report(token, propertyId, {
      dateRanges: [curRange],
      dimensions: [{ name: "sessionSource" }, { name: "landingPagePlusQueryString" }],
      metrics: [{ name: "sessions" }, { name: "engagementRate" }],
      orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
      limit: 200,
    }),
    runGa4Report(token, propertyId, {
      dateRanges: [curRange],
      dimensions: [{ name: "eventName" }],
      metrics: [{ name: "eventCount" }],
      dimensionFilter: {
        filter: {
          fieldName: "eventName",
          inListFilter: {
            values: ["scroll_depth", "code_copy", "outbound_click", "page_engagement"],
          },
        },
      },
    }),
  ]);

  const parseOverviewRow = (row) => ({
    sessions: Number(row?.metricValues?.[0]?.value || 0),
    pageviews: Number(row?.metricValues?.[1]?.value || 0),
    engagementRate: Number(row?.metricValues?.[2]?.value || 0),
  });

  const curOverview = parseOverviewRow(overviewReport.rows?.[0]);
  const prevOverview = parseOverviewRow(overviewReport.rows?.[1]);

  const aiReferrals = [];
  let aiTotalSessions = 0;
  for (const row of aiReport.rows || []) {
    const source = row.dimensionValues?.[0]?.value || "";
    const landingPage = row.dimensionValues?.[1]?.value || "/";
    if (AI_REFERRAL_REGEX.test(source)) {
      const sessions = Number(row.metricValues?.[0]?.value || 0);
      const engagementRate = Number(row.metricValues?.[1]?.value || 0);
      aiTotalSessions += sessions;
      aiReferrals.push({ source, landingPage, sessions, engagementRate });
    }
  }

  const customEvents = (eventsReport.rows || []).map((row) => ({
    eventName: row.dimensionValues?.[0]?.value || "",
    count: Number(row.metricValues?.[0]?.value || 0),
  }));

  return {
    available: true,
    propertyId,
    curOverview,
    prevOverview,
    aiTotalSessions,
    aiReferrals: aiReferrals.slice(0, 15),
    customEvents,
  };
}

async function collectPsiData(rootDir) {
  const posts = loadBlogPosts(rootDir, SITE_URL).sort((a, b) => {
    const da = new Date(a.date || 0).valueOf();
    const db = new Date(b.date || 0).valueOf();
    return db - da;
  });
  const targets = [
    { label: "首頁", url: `${SITE_URL}/` },
    ...(posts[0] ? [{ label: `最新文章 (${posts[0].title.slice(0, 20)})`, url: posts[0].url }] : []),
  ];

  const apiKey = process.env.PSI_API_KEY?.trim();
  const results = [];

  for (const target of targets) {
    const params = new URLSearchParams({
      url: target.url,
      strategy: "mobile",
    });
    params.append("category", "performance");
    params.append("category", "seo");
    if (apiKey) params.set("key", apiKey);

    try {
      const data = await fetchJson(
        `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params.toString()}`
      );
      const cats = data.lighthouseResult?.categories || {};
      const audits = data.lighthouseResult?.audits || {};
      results.push({
        label: target.label,
        url: target.url,
        ok: true,
        performance: Math.round((cats.performance?.score || 0) * 100),
        seo: Math.round((cats.seo?.score || 0) * 100),
        lcp: audits["largest-contentful-paint"]?.displayValue || "-",
        inp:
          audits["interaction-to-next-paint"]?.displayValue ||
          audits["total-blocking-time"]?.displayValue ||
          "-",
        cls: audits["cumulative-layout-shift"]?.displayValue || "-",
      });
    } catch (err) {
      results.push({
        label: target.label,
        url: target.url,
        ok: false,
        error: err.message,
      });
    }
  }

  return results;
}

function buildTopActions(audit, gsc, ga4, psi) {
  const actions = [];

  for (const err of audit.errors) {
    actions.push(`[站內嚴重錯誤] ${err}`);
  }

  if (gsc.available) {
    for (const issue of gsc.inspectionIssues.slice(0, 2)) {
      actions.push(
        `[索引異常] 檢查「${issue.title || shortenUrl(issue.url)}」(${issue.verdict}: ${issue.coverageState})`
      );
    }
    for (const row of gsc.lowCtr.slice(0, 2)) {
      actions.push(
        `[Title / Description 優化] \`${shortenUrl(row.keys[0])}\` 曝光 ${row.impressions}、排名 ${row.position.toFixed(1)}，但 CTR 僅 ${(row.ctr * 100).toFixed(2)}%`
      );
    }
    for (const row of gsc.strikingDistance.slice(0, 2)) {
      actions.push(
        `[衝刺首頁] \`${shortenUrl(row.keys[0])}\` 平均排名 ${row.position.toFixed(1)}（曝光 ${row.impressions}），建議補齊 FAQ / 內部連結`
      );
    }
    for (const row of gsc.decayPages.slice(0, 2)) {
      actions.push(
        `[流量衰退翻新] \`${shortenUrl(row.url)}\` 點擊下降 ${(row.dropRate * 100).toFixed(0)}%（${row.prevClicks} → ${row.curClicks}）`
      );
    }
  }

  for (const item of psi) {
    if (item.ok && (item.performance < 85 || item.seo < 95)) {
      actions.push(
        `[效能/SEO 分數偏低] ${item.label} Mobile Performance=${item.performance}, SEO=${item.seo} (LCP ${item.lcp})`
      );
    }
  }

  if (audit.missingDescription.length > 0) {
    actions.push(`[補齊摘要] 有 ${audit.missingDescription.length} 篇文章缺少 description，影響搜尋摘要與 GEO 引用`);
  }

  if (audit.stalePosts.length > 0) {
    const oldest = audit.stalePosts[0];
    actions.push(
      `[舊文翻新] 全站共 ${audit.stalePosts.length} 篇文章超過 2 年未更新，優先檢視《${oldest.title}》（${oldest.lastUpdated}）`
    );
  }

  if (ga4.available && ga4.aiTotalSessions === 0) {
    actions.push("[GEO 觀察] 近期間尚未偵測到明確 AI 引擎轉介流量，建議檢視重點技術文的結構化問答與 `llms.txt` 摘要");
  }

  if (actions.length < 5) {
    for (const w of audit.warnings) {
      if (actions.length >= 5) break;
      actions.push(`[站內檢查] ${w}`);
    }
  }

  return actions.slice(0, 5);
}

function renderMarkdownReport({ generatedAt, days, audit, gsc, ga4, psi }) {
  const lines = [];
  lines.push(`# eandev.com 每月 SEO / GEO 與網站健檢報告`);
  lines.push("");
  lines.push(`- **產出時間**：${generatedAt}`);
  lines.push(`- **觀察週期**：近 ${days} 天（對比前 ${days} 天）`);
  lines.push(`- **文章總數**：${audit.stats.totalPosts} 篇（超過 2 年未更新：${audit.stats.stalePostsCount} 篇）`);
  lines.push("");

  // Executive KPI Table
  lines.push("## 1. 總覽 KPI");
  lines.push("");
  lines.push("| 指標來源 | 關鍵指標 | 本期數據 | 變化 / 狀態 |");
  lines.push("| :--- | :--- | :--- | :--- |");
  lines.push(
    `| 站內健檢 | 嚴重錯誤 / 警告 | ${audit.errors.length} 錯誤 / ${audit.warnings.length} 警告 | ${audit.ok ? "✅ 通過" : "❌ 需修復"} |`
  );
  if (gsc.available) {
    lines.push(
      `| Google Search Console | 點擊 / 曝光 / 平均 CTR | ${gsc.curTotals.clicks} / ${gsc.curTotals.impressions} / ${(gsc.curTotals.ctr * 100).toFixed(2)}% | 點擊 ${formatPctDelta(gsc.curTotals.clicks, gsc.prevTotals.clicks)}、曝光 ${formatPctDelta(gsc.curTotals.impressions, gsc.prevTotals.impressions)} |`
    );
    lines.push(
      `| GSC URL Inspection | 抽檢近 ${gsc.inspectedCount} 篇文章 | ${gsc.inspectedCount - gsc.inspectionIssues.length}/${gsc.inspectedCount} 已收錄 | ${gsc.inspectionIssues.length === 0 ? "✅ 正常" : `⚠️ ${gsc.inspectionIssues.length} 篇待處理`} |`
    );
  } else {
    lines.push(`| Google Search Console | 搜尋數據 | 未連線 | ${gsc.reason} |`);
  }

  if (ga4.available) {
    lines.push(
      `| GA4 網站流量 | Sessions / 瀏覽量 / 互動率 | ${ga4.curOverview.sessions} / ${ga4.curOverview.pageviews} / ${(ga4.curOverview.engagementRate * 100).toFixed(1)}% | Sessions ${formatPctDelta(ga4.curOverview.sessions, ga4.prevOverview.sessions)} |`
    );
    lines.push(
      `| GA4 AI 轉介 (GEO) | AI 引擎導入 Sessions | ${ga4.aiTotalSessions} | ${ga4.aiReferrals.length} 個來源頁組合 |`
    );
  } else {
    lines.push(`| GA4 網站流量 | 行為與 GEO 流量 | 未連線 | ${ga4.reason} |`);
  }
  lines.push("");

  // Top 5 Actions
  const topActions = buildTopActions(audit, gsc, ga4, psi);
  lines.push("## 2. Top 5 優先行動項目");
  lines.push("");
  if (topActions.length === 0) {
    lines.push("- [x] 目前無急迫異常項目，維持既有發文與更新節奏。");
  } else {
    for (const action of topActions) {
      lines.push(`- [ ] ${action}`);
    }
  }
  lines.push("");

  // Section 3: GSC
  lines.push("## 3. Google Search Console 分析");
  lines.push("");
  if (!gsc.available) {
    lines.push(`> ⏭️ 已略過 GSC 分析：${gsc.reason}。設定方式請見 \`docs/seo-automation-setup.md\`。`);
  } else {
    lines.push(`觀察區間：\`${gsc.range}\`（對比 \`${gsc.prevRange}\`）`);
    lines.push("");
    if (gsc.lowCtr.length > 0) {
      lines.push("### 高曝光低 CTR（建議優化 Title / Description）");
      lines.push("| 頁面 | 曝光 | 點擊 | CTR | 平均排名 |");
      lines.push("| :--- | ---: | ---: | ---: | ---: |");
      for (const r of gsc.lowCtr) {
        lines.push(
          `| \`${shortenUrl(r.keys[0])}\` | ${r.impressions} | ${r.clicks} | ${(r.ctr * 100).toFixed(2)}% | ${r.position.toFixed(1)} |`
        );
      }
      lines.push("");
    }
    if (gsc.strikingDistance.length > 0) {
      lines.push("### 第 2 頁邊緣潛力文（排名 8–20）");
      lines.push("| 頁面 | 平均排名 | 曝光 | 點擊 |");
      lines.push("| :--- | ---: | ---: | ---: |");
      for (const r of gsc.strikingDistance) {
        lines.push(
          `| \`${shortenUrl(r.keys[0])}\` | ${r.position.toFixed(1)} | ${r.impressions} | ${r.clicks} |`
        );
      }
      lines.push("");
    }
    if (gsc.decayPages.length > 0) {
      lines.push("### 點擊衰退文章（跌幅 ≥ 30%）");
      lines.push("| 頁面 | 上期點擊 | 本期點擊 | 跌幅 |");
      lines.push("| :--- | ---: | ---: | ---: |");
      for (const d of gsc.decayPages) {
        lines.push(
          `| \`${shortenUrl(d.url)}\` | ${d.prevClicks} | ${d.curClicks} | -${(d.dropRate * 100).toFixed(0)}% |`
        );
      }
      lines.push("");
    }
    if (gsc.topQueries.length > 0) {
      lines.push("### 熱門搜尋關鍵字（Top 15）");
      lines.push("| 關鍵字 | 點擊 | 曝光 | CTR | 平均排名 |");
      lines.push("| :--- | ---: | ---: | ---: | ---: |");
      for (const q of gsc.topQueries) {
        lines.push(
          `| ${q.keys[0]} | ${q.clicks} | ${q.impressions} | ${(q.ctr * 100).toFixed(2)}% | ${q.position.toFixed(1)} |`
        );
      }
      lines.push("");
    }
    if (gsc.inspectionIssues.length > 0) {
      lines.push("### URL Inspection 收錄異常");
      for (const issue of gsc.inspectionIssues) {
        lines.push(`- ⚠️ \`${shortenUrl(issue.url)}\` — **${issue.verdict}** (${issue.coverageState})`);
      }
      lines.push("");
    }
  }
  lines.push("");

  // Section 4: GA4 & GEO
  lines.push("## 4. GA4 與 GEO（AI 搜尋引用）追蹤");
  lines.push("");
  if (!ga4.available) {
    lines.push(`> ⏭️ 已略過 GA4 分析：${ga4.reason}。`);
  } else {
    lines.push("### AI 引擎轉介流量（ChatGPT / Perplexity / Claude / Gemini）");
    if (ga4.aiReferrals.length === 0) {
      lines.push("- 本週期尚未觀測到符合 AI 來源規則的轉介流量。");
    } else {
      lines.push("| 來源 | 著陸頁 | Sessions | 互動率 |");
      lines.push("| :--- | :--- | ---: | ---: |");
      for (const r of ga4.aiReferrals) {
        lines.push(
          `| ${r.source} | \`${r.landingPage}\` | ${r.sessions} | ${(r.engagementRate * 100).toFixed(1)}% |`
        );
      }
    }
    lines.push("");
    if (ga4.customEvents.length > 0) {
      lines.push("### 站內深度互動事件");
      lines.push("| 事件名稱 | 觸發次數 |");
      lines.push("| :--- | ---: |");
      for (const ev of ga4.customEvents) {
        lines.push(`| \`${ev.eventName}\` | ${ev.count} |`);
      }
      lines.push("");
    }
  }
  lines.push("");

  // Section 5: PageSpeed Insights
  lines.push("## 5. Core Web Vitals（PageSpeed Insights Mobile）");
  lines.push("");
  if (psi.length === 0) {
    lines.push("> ⏭️ 已略過 PageSpeed Insights 測試（`--skip-psi`）。");
  } else {
    lines.push("| 測試目標 | Performance | SEO | LCP | INP/TBT | CLS |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const item of psi) {
      if (item.ok) {
        lines.push(
          `| ${item.label} | ${item.performance} | ${item.seo} | ${item.lcp} | ${item.inp} | ${item.cls} |`
        );
      } else {
        lines.push(`| ${item.label} | ⚠️ 測試失敗 | - | - | - | ${item.error} |`);
      }
    }
  }
  lines.push("");

  // Section 6: Static Audit & Stale Posts
  lines.push("## 6. 站內結構與內容新鮮度盤點");
  lines.push("");
  if (audit.liveResults.length > 0) {
    lines.push("### 線上端點檢查");
    for (const r of audit.liveResults) {
      lines.push(`- ${r.ok ? "✅" : "⚠️"} ${r.url} (HTTP ${r.status})`);
    }
    lines.push("");
  }
  if (audit.warnings.length > 0) {
    lines.push("### 靜態檢查警告");
    for (const w of audit.warnings) {
      lines.push(`- ⚠️ ${w}`);
    }
    lines.push("");
  }
  if (audit.stalePosts.length > 0) {
    lines.push(`### 超過 2 年未更新文章（顯示前 10 篇，共 ${audit.stalePosts.length} 篇）`);
    lines.push("| 最後更新 | 文章標題 | 路徑 |");
    lines.push("| :--- | :--- | :--- |");
    for (const p of audit.stalePosts.slice(0, 10)) {
      lines.push(`| ${p.lastUpdated} | ${p.title} | \`${p.relPath}\` |`);
    }
    lines.push("");
  }

  // Section 7: Quarterly Roundtable Reminder
  lines.push("## 7. 季度深度健檢提醒");
  lines.push("");
  lines.push(
    "- 每季建議搭配近 3 個月的數據報告，執行 `docs/analysis/blog-roundtable-prompts.md` 多視角審查（或使用 `/teamwork`），並同步更新 `docs/analysis/action-items.md`。"
  );
  lines.push("");

  return lines.join("\n");
}

async function main() {
  const rootDir = process.cwd();
  loadEnv(rootDir);

  const opts = parseArgs(process.argv.slice(2));
  const generatedAt = new Date().toISOString();

  const [audit, gsc, ga4, psi] = await Promise.all([
    runAudit({ rootDir, sourceOnly: opts.sourceOnly, live: opts.live }),
    collectGscData(rootDir, opts.days).catch((err) => ({
      available: false,
      reason: `GSC 查詢失敗：${err.message}`,
    })),
    collectGa4Data(rootDir, opts.days).catch((err) => ({
      available: false,
      reason: `GA4 查詢失敗：${err.message}`,
    })),
    opts.skipPsi ? Promise.resolve([]) : collectPsiData(rootDir),
  ]);

  const markdown = renderMarkdownReport({
    generatedAt,
    days: opts.days,
    audit,
    gsc,
    ga4,
    psi,
  });

  if (opts.out) {
    const outPath = path.isAbsolute(opts.out) ? opts.out : path.resolve(rootDir, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, markdown, "utf8");
    console.log(`✅ 月報已寫入：${outPath}`);
  } else {
    console.log(markdown);
  }
}

main().catch((err) => {
  console.error(`❌ 產出月報失敗：${err.message}`);
  process.exit(1);
});
