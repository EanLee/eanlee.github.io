# SEO / GEO 自動化索引與定期健檢設定指南

本指南說明如何在 **Cloudflare Pages 作為主 CI/CD** 的架構下，串接 **Google Search Console (GSC)**、**Google Analytics 4 (GA4)**、**PageSpeed Insights** 與 **IndexNow**，並建立「發文後自動通知索引」與「每月自動健檢回顧」閉環。

---

## 1. 整體架構（Cloudflare Pages + GitHub Actions 輕量伴隨模式）

所有腳本皆為 **純 Node.js (ESM) 零外部相依**，不增加 Cloudflare Pages 的 `pnpm install` 與建置時間；GitHub Actions 也不跑 `pnpm install`，只負責等待 Cloudflare 部署完成後通知搜尋引擎，以及每月產出一份 GitHub Issue 報告（不直接 commit 回 `main`，避免觸發不必要的 Cloudflare 重建）。

```mermaid
flowchart LR
    Push["Push to main (新增/修改文章)"] --> CF["Cloudflare Pages CI/CD<br/>pnpm run build -> eandev.com"]
    Push --> GH1["GitHub Action: seo-post-deploy.yml<br/>(--wait-live 輪詢 200 OK)"]
    CF --> Live["https://eandev.com 上線"]
    Live --> GH1
    GH1 -->|"POST 異動 URL"| IndexNow["IndexNow API<br/>(Bing / ChatGPT Search)"]
    GH1 -->|"PUT sitemap-index.xml"| GSC["Google Search Console API"]

    Cron["每月 1 號排程 / 手動觸發"] --> GH2["GitHub Action: monthly-seo-review.yml"]
    GH2 -->|"GSC + GA4 + PSI + 站內檢查"| Issue["自動建立 GitHub Issue<br/>(Top 5 優先行動項目)"]
    Issue -->|"每季彙整"| Roundtable["季度多視角圓桌審查<br/>blog-roundtable-prompts.md"]

    Local["本機 CLI (pnpm run seo:*)"] --> GSC
    Local --> GA4["GA4 Data API"]
    Local --> IndexNow
```

---

## 2. Google Cloud Service Account 設定步驟

### Step 1：建立專案與啟用 API
1. 前往 [Google Cloud Console](https://console.cloud.google.com/)，建立或選擇專案（例如 `eandev-seo-automation`）。
2. 在 **API 與服務 → 程式庫** 搜尋並啟用以下兩項 API：
   - **Google Search Console API**
   - **Google Analytics Data API**

### Step 2：建立 Service Account 與金鑰
1. 前往 **IAM 與管理 → 服務帳戶 → 建立服務帳戶**（名稱例如 `seo-bot`）。
2. 建立完成後點進該服務帳戶，複製其電子郵件地址（格式類似 `seo-bot@your-project.iam.gserviceaccount.com`）。
3. 切換到 **金鑰 → 新增金鑰 → 建立新金鑰 → JSON**，下載檔案。
4. 若要在本機測試，可將檔案存為專案根目錄的 `gcp-credentials.json`（已列入 `.gitignore`，切勿 commit）。

### Step 3：授權給 Google Search Console
1. 前往 [Google Search Console](https://search.google.com/search-console) 選擇資源 `eandev.com`（網域資源為 `sc-domain:eandev.com`；若為網址前置資源則為 `https://eandev.com/`）。
2. 前往 **設定 → 使用者和權限 → 新增使用者**。
3. 貼上 Service Account 的 email，權限建議選擇 **完整（Full）**（若只需要月報查詢、不透過 API 自動重新提交 Sitemap，可改選「受限 / Restricted」，但無法呼叫 Sitemaps `PUT` API）。

### Step 4：授權給 Google Analytics 4
1. 前往 [Google Analytics](https://analytics.google.com/) → 左下角 **管理（Admin）**。
2. 確認 **資源（Property）** 欄位：
   - 點擊 **資源設定（Property Settings）**，記下右上角的純數字 **資源 ID（Property ID）**（例如 `123456789`）。
   - ⚠️ 注意：**不是** `BaseHead.astro` 裡的評估 ID `G-4HXSCXTZKZ`，GA4 Data API 需要的是純數字 Property ID。
3. 點擊 **資源存取權管理 → `+` → 新增使用者**，貼上 Service Account email，角色選擇 **檢視者（Viewer）** 即可。

---

## 3. 環境變數與 GitHub Secrets 對照表

前往 GitHub Repo → **Settings → Secrets and variables → Actions → New repository secret** 新增以下 Secrets；本機開發則可複製 `.env.example` 為 `.env.local` 填入。

| 變數 / Secret 名稱 | 必填 | 說明與範例值 |
| :--- | :---: | :--- |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | CI 必填 | 下載的 Service Account JSON **完整內容**（或 Base64 字串）。本機可改用 `GOOGLE_APPLICATION_CREDENTIALS=./gcp-credentials.json`。 |
| `GSC_SITE_URL` | 建議 | 預設 `sc-domain:eandev.com`。若你的 GSC 資源是網址前置型，請設為 `https://eandev.com/`。 |
| `GA4_PROPERTY_ID` | 建議 | GA4 後台的純數字 Property ID（如 `123456789`）。未設定時月報會自動略過 GA4 區段。 |
| `INDEXNOW_KEY` | 選填 | 預設對應 `public/4ff9287b5498a7d5cec27dcc9ef473fc.txt`；若未來輪換金鑰，請同步更新 `public/<key>.txt` 與此變數。 |
| `PSI_API_KEY` | 選填 | Google PageSpeed Insights API Key。不填也可呼叫，但填寫可避免匿名共用額度限流。 |

---

## 4. 日常與定期指令速查表

### A. 站內 SEO / GEO 體檢
```bash
# 完整檢查（原始碼 + dist/ 建置產物，建議建置後執行）
pnpm run build && pnpm run seo:audit

# 只檢查原始碼與檢查線上端點（robots.txt / sitemap / llms.txt / IndexNow key）
pnpm run seo:audit -- --source-only --live

# 輸出 JSON 或將警告視為失敗（適合納入嚴格檢查）
pnpm run seo:audit -- --json
pnpm run seo:audit -- --strict
```

### B. 主動通知索引與全站索引診斷（IndexNow + GSC Sitemap / URL Inspection）
```bash
# 檢查本機建置 Sitemap 中所有頁面的 Google 收錄狀態
pnpm run seo:inspect

# 直接檢查線上 Sitemap（https://eandev.com/sitemap-index.xml）所有頁面的收錄狀態並存檔
pnpm run seo:inspect -- --live-sitemap --out docs/analysis/index-audit-latest.md

# Dry-run 預覽最近 3 篇文章會推送的 Payload（不實際發送請求）
pnpm run seo:index -- --dry-run --recent 3

# 檢查自某次 commit 以來的異動文章並推送
pnpm run seo:index -- --since HEAD~1

# 推送指定 URL 並等待 Cloudflare Pages 線上端點回傳 200
pnpm run seo:index -- --urls https://eandev.com/post/software/your-post/ --wait-live
```

### C. 每月定期回顧與季度圓桌整合
```bash
# 在本機產出完整月報（純標準輸出）
pnpm run seo:review

# 快速試跑（僅原始碼檢查 + 略過 PageSpeed Insights）
pnpm run seo:review -- --source-only --skip-psi

# 輸出月報至檔案保存
pnpm run seo:review -- --out docs/analysis/monthly-review-2026-11.md
```

**建議運作節奏：**
1. **每次發文 / 更新（全自動）**：Push 到 `main` 後，Cloudflare Pages 自動建置部署，同時 `.github/workflows/seo-post-deploy.yml` 會輪詢線上狀態並推送 IndexNow 與 GSC Sitemap。
2. **每月 1 號（半自動）**：`.github/workflows/monthly-seo-review.yml` 自動開立 GitHub Issue，彙整「Top 5 優先行動項目」（高曝光低點擊、第 2 頁潛力文、收錄異常、AI 來源流量、舊文翻新）。
3. **每季一次（深度策略）**：搭配近 3 個月的月報數據，執行 [blog-roundtable-prompts.md](./analysis/blog-roundtable-prompts.md) 的多視角審查，並同步更新 [action-items.md](./analysis/action-items.md)。
