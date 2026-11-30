import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_GSC_SITE_URL,
  DEFAULT_INDEXNOW_KEY,
  SITE_HOST,
  SITE_URL,
  SITEMAP_URL,
} from "./lib/config.mjs";
import { loadEnv } from "./lib/env.mjs";
import { getGoogleAccessToken } from "./lib/google-auth.mjs";
import { loadBlogPosts } from "./lib/posts.mjs";

function parseArgs(argv) {
  const opts = {
    since: null,
    urls: [],
    recent: 0,
    waitLive: false,
    timeoutSec: 300,
    sitemapOnly: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--since" && argv[i + 1]) {
      opts.since = argv[++i];
    } else if (arg === "--urls" && argv[i + 1]) {
      opts.urls.push(
        ...argv[++i]
          .split(",")
          .map((u) => u.trim())
          .filter(Boolean)
      );
    } else if (arg === "--recent" && argv[i + 1]) {
      opts.recent = Number.parseInt(argv[++i], 10) || 0;
    } else if (arg === "--wait-live") {
      opts.waitLive = true;
    } else if (arg === "--timeout" && argv[i + 1]) {
      opts.timeoutSec = Number.parseInt(argv[++i], 10) || 300;
    } else if (arg === "--sitemap-only") {
      opts.sitemapOnly = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

function getChangedFilesSince(ref, rootDir) {
  const output = execFileSync("git", ["diff", "--name-only", ref, "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}

function mapChangedFilesToUrls(files, rootDir) {
  const urls = new Set();
  let topLevelChanged = false;

  for (const file of files) {
    const absPath = path.join(rootDir, file);
    if (!fs.existsSync(absPath)) continue;

    if (/^src\/content\/blog\/(.+)\/index\.md$/i.test(file)) {
      const relDir = file
        .replace(/^src\/content\/blog\//i, "")
        .replace(/\/index\.md$/i, "")
        .toLowerCase();
      urls.add(`${SITE_URL}/post/${relDir}/`);
      continue;
    }

    if (/^src\/content\/projects\/([^/]+)\.md$/i.test(file)) {
      const slug = path.basename(file, ".md").toLowerCase();
      urls.add(`${SITE_URL}/projects/${slug}/`);
      urls.add(`${SITE_URL}/projects/`);
      continue;
    }

    if (/^src\/pages\/([A-Za-z0-9_-]+)\.astro$/i.test(file)) {
      const name = path.basename(file, ".astro").toLowerCase();
      if (name === "404") continue;
      if (name === "index") {
        topLevelChanged = true;
        urls.add(`${SITE_URL}/`);
      } else {
        topLevelChanged = true;
        urls.add(`${SITE_URL}/${name}/`);
      }
    }
  }

  if (topLevelChanged) {
    urls.add(`${SITE_URL}/`);
  }

  return Array.from(urls);
}

async function waitForLiveUrls(urls, keyLocation, timeoutSec) {
  const targets = [keyLocation, ...urls.slice(0, 10)];
  const deadline = Date.now() + timeoutSec * 1000;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    let allReady = true;
    const pending = [];

    for (const target of targets) {
      try {
        const res = await fetch(target, { method: "GET" });
        if (res.status !== 200) {
          allReady = false;
          pending.push(`${target} (${res.status})`);
        }
      } catch (err) {
        allReady = false;
        pending.push(`${target} (${err.message})`);
      }
    }

    if (allReady) {
      console.log(`✅ Cloudflare Pages 線上資源已就緒（檢查 ${targets.length} 個 URL）`);
      return true;
    }

    const remainingSec = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    console.log(
      `⏳ 第 ${attempt} 次檢查尚未全部就緒（剩餘 ${remainingSec}s）：${pending.slice(0, 3).join(", ")}`
    );
    if (Date.now() + 15000 >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 15000));
  }

  console.warn(`⚠️ 等待超過 ${timeoutSec}s 仍有部分 URL 未回傳 200，仍繼續執行推送`);
  return false;
}

async function submitIndexNow(urlList, indexNowKey, dryRun) {
  const keyLocation = `${SITE_URL}/${indexNowKey}.txt`;
  const payload = {
    host: SITE_HOST,
    key: indexNowKey,
    keyLocation,
    urlList,
  };

  if (dryRun) {
    console.log("\n[Dry Run] IndexNow Payload:");
    console.log(JSON.stringify(payload, null, 2));
    return { skipped: false, dryRun: true, count: urlList.length };
  }

  const res = await fetch("https://api.indexnow.org/indexnow", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  });

  const bodyText = await res.text();
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`IndexNow 提交失敗 (${res.status}): ${bodyText}`);
  }

  console.log(`✅ IndexNow 已推送 ${urlList.length} 個 URL (HTTP ${res.status})`);
  return { skipped: false, dryRun: false, status: res.status, count: urlList.length };
}

async function submitGscSitemap(rootDir, dryRun) {
  const gscSiteUrl = (process.env.GSC_SITE_URL || DEFAULT_GSC_SITE_URL).trim();
  const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
    gscSiteUrl
  )}/sitemaps/${encodeURIComponent(SITEMAP_URL)}`;

  if (dryRun) {
    console.log(`\n[Dry Run] GSC Sitemaps API: PUT ${endpoint}`);
    return { skipped: false, dryRun: true };
  }

  const token = await getGoogleAccessToken(
    ["https://www.googleapis.com/auth/webmasters"],
    rootDir
  );
  if (!token) {
    console.log(
      "ℹ️ 未設定 Google Service Account（GOOGLE_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS），略過 GSC Sitemap 提交"
    );
    return { skipped: true };
  }

  const res = await fetch(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Length": "0",
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GSC Sitemap 提交失敗 (${res.status}): ${errText}`);
  }

  console.log(`✅ 已向 Google Search Console 重新提交 Sitemap：${SITEMAP_URL}`);
  return { skipped: false, status: res.status };
}

async function main() {
  const rootDir = process.cwd();
  loadEnv(rootDir);

  const opts = parseArgs(process.argv.slice(2));
  const indexNowKey = (process.env.INDEXNOW_KEY || DEFAULT_INDEXNOW_KEY).trim();
  const keyLocation = `${SITE_URL}/${indexNowKey}.txt`;

  const urlSet = new Set(opts.urls);

  if (opts.since) {
    const changedFiles = getChangedFilesSince(opts.since, rootDir);
    for (const url of mapChangedFilesToUrls(changedFiles, rootDir)) {
      urlSet.add(url);
    }
  }

  if (opts.recent > 0) {
    const posts = loadBlogPosts(rootDir, SITE_URL).sort((a, b) => {
      const da = new Date(a.lastmod || a.date || 0).valueOf();
      const db = new Date(b.lastmod || b.date || 0).valueOf();
      return db - da;
    });
    for (const post of posts.slice(0, opts.recent)) {
      urlSet.add(post.url);
    }
  }

  const targetUrls = Array.from(urlSet);

  if (targetUrls.length === 0 && !opts.sitemapOnly) {
    console.log("ℹ️ 本次沒有偵測到需通知索引的異動 URL，結束執行。");
    return;
  }

  if (opts.waitLive && !opts.dryRun) {
    await waitForLiveUrls(targetUrls, keyLocation, opts.timeoutSec);
  }

  if (!opts.sitemapOnly && targetUrls.length > 0) {
    await submitIndexNow(targetUrls, indexNowKey, opts.dryRun);
  }

  await submitGscSitemap(rootDir, opts.dryRun);
}

main().catch((err) => {
  console.error(`❌ 索引通知執行錯誤：${err.message}`);
  process.exit(1);
});
