import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_INDEXNOW_KEY, SITE_URL } from "./lib/config.mjs";
import { loadEnv } from "./lib/env.mjs";
import { loadBlogPosts } from "./lib/posts.mjs";

const TWO_YEARS_MS = 730 * 24 * 60 * 60 * 1000;

function collectHtmlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectHtmlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      results.push(full);
    }
  }
  return results;
}

function loadRedirectSources(rootDir) {
  const redirectFile = path.join(rootDir, "public", "_redirects");
  const sources = new Set();
  if (!fs.existsSync(redirectFile)) return sources;
  const lines = fs.readFileSync(redirectFile, "utf8").replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [src] = trimmed.split(/\s+/);
    if (src) {
      sources.add(src);
      sources.add(src.endsWith("/") ? src.slice(0, -1) : `${src}/`);
    }
  }
  return sources;
}

function extractMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `<meta[^>]*\\b${attrName}=["']${escaped}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>|<meta[^>]*\\bcontent=["']([^"']*)["'][^>]*\\b${attrName}=["']${escaped}["'][^>]*>`,
    "i"
  );
  const match = html.match(regex);
  return match ? (match[1] ?? match[2] ?? "").trim() : null;
}

function resolveDistPath(distDir, urlPath) {
  const clean = urlPath.split("#")[0].split("?")[0];
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    decoded = clean;
  }

  const rel = decoded.replace(/^\/+/, "");
  if (!rel) {
    return fs.existsSync(path.join(distDir, "index.html"));
  }

  const exact = path.join(distDir, rel);
  if (fs.existsSync(exact) && fs.statSync(exact).isFile()) return true;
  if (fs.existsSync(path.join(exact, "index.html"))) return true;
  if (fs.existsSync(`${exact}.html`)) return true;
  return false;
}

/**
 * Run static source, built `dist/`, and optional live URL SEO/GEO checks.
 * @param {{ rootDir?: string, sourceOnly?: boolean, live?: boolean }} [options]
 */
export async function runAudit(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  loadEnv(rootDir);

  const indexNowKey = (process.env.INDEXNOW_KEY || DEFAULT_INDEXNOW_KEY).trim();
  const errors = [];
  const warnings = [];
  const info = [];

  // 1. Source checks
  const posts = loadBlogPosts(rootDir, SITE_URL);
  const titleMap = new Map();
  const descMap = new Map();
  const missingDescription = [];
  const descriptionLengthWarnings = [];
  const missingCover = [];
  const stalePosts = [];
  const now = Date.now();

  for (const post of posts) {
    if (post.title) {
      const list = titleMap.get(post.title) || [];
      list.push(post.relPath);
      titleMap.set(post.title, list);
    } else {
      errors.push(`文章缺少 title：${post.relPath}`);
    }

    if (!post.description) {
      missingDescription.push(post.relPath);
      warnings.push(`文章缺少 description：${post.relPath}`);
    } else {
      const dList = descMap.get(post.description) || [];
      dList.push(post.relPath);
      descMap.set(post.description, dList);

      if (post.description.length < 40 || post.description.length > 170) {
        descriptionLengthWarnings.push({
          relPath: post.relPath,
          length: post.description.length,
        });
      }
    }

    if (!post.coverImage) {
      missingCover.push(post.relPath);
    }

    const effectiveDate = post.lastmod || post.date;
    if (effectiveDate) {
      const ageMs = now - new Date(effectiveDate).valueOf();
      if (ageMs > TWO_YEARS_MS) {
        stalePosts.push({
          title: post.title,
          url: post.url,
          relPath: post.relPath,
          lastUpdated: effectiveDate.slice(0, 10),
        });
      }
    }
  }

  for (const [dupTitle, files] of titleMap) {
    if (files.length > 1) {
      warnings.push(`重複文章標題 "${dupTitle}"：${files.join(", ")}`);
    }
  }
  for (const [dupDesc, files] of descMap) {
    if (files.length > 1) {
      warnings.push(`重複文章 description "${dupDesc.slice(0, 40)}..."：${files.join(", ")}`);
    }
  }

  if (descriptionLengthWarnings.length > 0) {
    warnings.push(
      `有 ${descriptionLengthWarnings.length} 篇文章 description 長度建議調整（非 40–170 字元）`
    );
  }

  const redundantRobots = path.join(rootDir, "public", "robots.txt");
  if (fs.existsSync(redundantRobots)) {
    warnings.push("發現冗餘的 public/robots.txt（astro-robots-txt 會在建置時覆寫它）");
  }

  const keyFilePath = path.join(rootDir, "public", `${indexNowKey}.txt`);
  if (!fs.existsSync(keyFilePath)) {
    errors.push(`缺少 IndexNow 驗證檔：public/${indexNowKey}.txt`);
  } else {
    const keyContent = fs.readFileSync(keyFilePath, "utf8").trim();
    if (keyContent !== indexNowKey) {
      errors.push(`IndexNow 驗證檔內容與金鑰不一致：public/${indexNowKey}.txt`);
    }
  }

  // 2. Built dist/ checks
  const distDir = path.join(rootDir, "dist");
  const distChecked = !options.sourceOnly && fs.existsSync(distDir);
  let htmlCount = 0;

  if (!options.sourceOnly && !fs.existsSync(distDir)) {
    warnings.push("找不到 dist/ 目錄，略過建置產物檢查（請先執行 pnpm run build）");
  } else if (distChecked) {
    const requiredFiles = [
      "sitemap-index.xml",
      "sitemap-0.xml",
      "robots.txt",
      "llms.txt",
      "rss.xml",
      `${indexNowKey}.txt`,
    ];
    for (const file of requiredFiles) {
      if (!fs.existsSync(path.join(distDir, file))) {
        errors.push(`dist/ 缺少必要 SEO 檔案：${file}`);
      }
    }

    const sitemap0Path = path.join(distDir, "sitemap-0.xml");
    if (fs.existsSync(sitemap0Path)) {
      const sitemapXml = fs.readFileSync(sitemap0Path, "utf8");
      if (!sitemapXml.includes("<lastmod>")) {
        warnings.push("dist/sitemap-0.xml 未包含 <lastmod> 標籤");
      }
    }

    const robotsPath = path.join(distDir, "robots.txt");
    if (fs.existsSync(robotsPath)) {
      const robotsTxt = fs.readFileSync(robotsPath, "utf8");
      for (const bot of ["OAI-SearchBot", "GPTBot", "ClaudeBot", "PerplexityBot"]) {
        if (!robotsTxt.includes(bot)) {
          warnings.push(`dist/robots.txt 未明確允許 AI 爬蟲：${bot}`);
        }
      }
    }

    const llmsPath = path.join(distDir, "llms.txt");
    if (fs.existsSync(llmsPath)) {
      const llmsTxt = fs.readFileSync(llmsPath, "utf8");
      let missingInLlms = 0;
      for (const post of posts) {
        if (!llmsTxt.includes(post.url)) {
          missingInLlms++;
        }
      }
      if (missingInLlms > 0) {
        warnings.push(`dist/llms.txt 缺少 ${missingInLlms} 篇文章連結`);
      }
    }

    const redirectSources = loadRedirectSources(rootDir);
    const htmlFiles = collectHtmlFiles(distDir);
    htmlCount = htmlFiles.length;
    const builtDescMap = new Map();
    const brokenInternalLinks = [];
    const legacyMdLinks = [];

    for (const htmlFile of htmlFiles) {
      const relHtml = path.relative(distDir, htmlFile).split(path.sep).join("/");
      const is404 = relHtml === "404.html";
      const html = fs.readFileSync(htmlFile, "utf8");
      const robotsMeta = extractMetaContent(html, "name", "robots") || "";
      const isNoindex = robotsMeta.toLowerCase().includes("noindex");

      if (!is404) {
        if (!/<title>[\s\S]*?<\/title>/i.test(html)) {
          errors.push(`HTML 缺少 <title>：dist/${relHtml}`);
        }
        if (!/<link[^>]*rel=["']canonical["'][^>]*>/i.test(html)) {
          errors.push(`HTML 缺少 canonical link：dist/${relHtml}`);
        }
      }

      const ogImage = extractMetaContent(html, "property", "og:image");
      if (ogImage) {
        let pathname = null;
        if (ogImage.startsWith(SITE_URL)) {
          pathname = ogImage.slice(SITE_URL.length) || "/";
        } else if (ogImage.startsWith("/")) {
          pathname = ogImage;
        }
        if (pathname && !resolveDistPath(distDir, pathname)) {
          errors.push(`og:image 指向不存在的檔案 (${ogImage})：dist/${relHtml}`);
        }
      } else if (!is404 && !isNoindex) {
        warnings.push(`HTML 缺少 og:image：dist/${relHtml}`);
      }

      if (!is404 && !isNoindex) {
        const desc = extractMetaContent(html, "name", "description");
        if (desc) {
          const list = builtDescMap.get(desc) || [];
          list.push(relHtml);
          builtDescMap.set(desc, list);
        }
      }

      const jsonLdRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
      let ldMatch;
      while ((ldMatch = jsonLdRegex.exec(html)) !== null) {
        try {
          JSON.parse(ldMatch[1]);
        } catch (err) {
          errors.push(`JSON-LD 解析失敗：dist/${relHtml} (${err.message})`);
        }
      }

      const linkRegex = /<a[^>]*\bhref=["'](\/[^"'#?]+)["']/gi;
      let linkMatch;
      while ((linkMatch = linkRegex.exec(html)) !== null) {
        const href = linkMatch[1];
        if (href.startsWith("//")) continue;
        let decodedHref = href;
        try {
          decodedHref = decodeURIComponent(href);
        } catch {
          decodedHref = href;
        }
        if (
          !resolveDistPath(distDir, href) &&
          !redirectSources.has(href) &&
          !redirectSources.has(decodedHref)
        ) {
          brokenInternalLinks.push({ page: relHtml, href });
        }
      }

      const mdHrefRegex = /<a[^>]*\bhref=["']([^"'#?]+\.md)(?:[#?][^"']*)?["']/gi;
      let mdMatch;
      while ((mdMatch = mdHrefRegex.exec(html)) !== null) {
        const mdHref = mdMatch[1];
        if (/^https?:\/\//i.test(mdHref)) continue;
        legacyMdLinks.push({ page: relHtml, href: mdHref });
      }
    }

    for (const [dupDesc, pages] of builtDescMap) {
      if (pages.length > 1) {
        warnings.push(
          `多個頁面共用相同 meta description (${pages.length} 頁，例如 ${pages.slice(0, 3).join(", ")})："${dupDesc.slice(0, 35)}..."`
        );
      }
    }

    if (brokenInternalLinks.length > 0) {
      const sample = brokenInternalLinks
        .slice(0, 5)
        .map((b) => `${b.page} -> ${b.href}`)
        .join("; ");
      warnings.push(
        `發現 ${brokenInternalLinks.length} 處疑似斷裂的站內連結（範例：${sample}）`
      );
    }

    if (legacyMdLinks.length > 0) {
      const sample = legacyMdLinks
        .slice(0, 5)
        .map((b) => `${b.page} -> ${b.href}`)
        .join("; ");
      warnings.push(
        `發現 ${legacyMdLinks.length} 處未轉換的 .md 內部連結（範例：${sample}）`
      );
    }
  }

  // 3. Optional live checks
  const liveResults = [];
  if (options.live) {
    const endpoints = [
      `${SITE_URL}/robots.txt`,
      `${SITE_URL}/sitemap-index.xml`,
      `${SITE_URL}/llms.txt`,
      `${SITE_URL}/${indexNowKey}.txt`,
    ];
    for (const endpoint of endpoints) {
      try {
        const res = await fetch(endpoint, { method: "GET" });
        liveResults.push({ url: endpoint, status: res.status, ok: res.ok });
        if (!res.ok) {
          warnings.push(`線上端點回應非 200 (${res.status})：${endpoint}`);
        }
      } catch (err) {
        liveResults.push({ url: endpoint, status: 0, ok: false, error: err.message });
        warnings.push(`線上端點連線失敗：${endpoint} (${err.message})`);
      }
    }
  }

  info.push(`掃描文章總數：${posts.length} 篇`);
  if (distChecked) info.push(`檢查建置 HTML 頁面數：${htmlCount} 頁`);
  info.push(`超過 2 年未更新文章：${stalePosts.length} 篇`);
  info.push(`缺少封面圖（使用預設 fallback）：${missingCover.length} 篇`);

  return {
    ok: errors.length === 0,
    stats: {
      totalPosts: posts.length,
      htmlPagesChecked: htmlCount,
      missingDescriptionCount: missingDescription.length,
      descriptionLengthWarningCount: descriptionLengthWarnings.length,
      missingCoverCount: missingCover.length,
      stalePostsCount: stalePosts.length,
    },
    stalePosts,
    missingDescription,
    descriptionLengthWarnings,
    liveResults,
    errors,
    warnings,
    info,
  };
}

function parseArgs(argv) {
  return {
    sourceOnly: argv.includes("--source-only"),
    live: argv.includes("--live"),
    json: argv.includes("--json"),
    strict: argv.includes("--strict"),
  };
}

const isCli =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  const result = await runAudit(args);

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log("=== SEO / GEO 站內健檢 ===");
    for (const line of result.info) console.log(`  • ${line}`);

    if (result.liveResults.length > 0) {
      console.log("\n[線上端點檢查]");
      for (const item of result.liveResults) {
        console.log(`  ${item.ok ? "✅" : "⚠️"} ${item.url} -> HTTP ${item.status}`);
      }
    }

    if (result.warnings.length > 0) {
      console.log(`\n[警告 ${result.warnings.length} 項]`);
      for (const w of result.warnings) console.log(`  ⚠️ ${w}`);
    }

    if (result.errors.length > 0) {
      console.log(`\n[嚴重錯誤 ${result.errors.length} 項]`);
      for (const e of result.errors) console.log(`  ❌ ${e}`);
    } else {
      console.log("\n✅ 0 項嚴重錯誤");
    }
  }

  const shouldFail = result.errors.length > 0 || (args.strict && result.warnings.length > 0);
  process.exit(shouldFail ? 1 : 0);
}
