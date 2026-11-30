# Google Search Console 全站索引診斷報告

- **檢測時間**：2026-11-29T14:26:14.376Z
- **GSC 資源**：`sc-domain:eandev.com`
- **URL 來源**：https://eandev.com/sitemap-index.xml
- **檢查總數**：169 頁（✅ 已編入索引：155 頁｜⚠️ 未編入索引／異常：14 頁）

> **API 邊界說明**：本報告透過 GSC URL Inspection API 逐一檢驗 Sitemap 內的所有 URL。若網站曾存在「已刪除且不在目前 Sitemap 中」的歷史 URL、外部帶參數錯誤連結或 404/轉址紀錄，該類項目僅會彙整於 Google Search Console 網頁後台的「網頁未編入索引」報表中，無法由 API 主動列舉。

## 1. 依索引狀態統計

| 索引狀態 (`coverageState`) | 頁數 | 占比 |
| :--- | ---: | ---: |
| 已提交並建立索引 | 155 | 91.7% |
| 已找到 - 目前尚未建立索引 | 8 | 4.7% |
| Google 無法辨識的網址 | 5 | 3.0% |
| 找不到網頁 (404) | 1 | 0.6% |

## 2. 依頁面類型統計

| 頁面類型 | 檢查總數 | 已編入索引 | 未編入索引 |
| :--- | ---: | ---: | ---: |
| `other` | 7 | 7 | 0 |
| `categories` | 18 | 14 | 4 |
| `post` | 69 | 69 | 0 |
| `projects` | 3 | 3 | 0 |
| `series` | 7 | 7 | 0 |
| `tags` | 65 | 55 | 10 |

## 3. 未編入索引／異常頁面明細

| 類型 | 狀態 (`coverageState`) | 路徑 | 最後檢索 | Canonical 備註 |
| :--- | :--- | :--- | :--- | :--- |
| `categories` | 找不到網頁 (404) | `/categories/` | 2026-08-02 | - |
| `categories` | 已找到 - 目前尚未建立索引 | `/categories/資訊安全/` | - | - |
| `categories` | Google 無法辨識的網址 | `/categories/開發雜談/` | - | - |
| `categories` | 已找到 - 目前尚未建立索引 | `/categories/container/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/單元測試/` | - | - |
| `tags` | Google 無法辨識的網址 | `/tags/版控/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/aspnet-core/` | - | - |
| `tags` | Google 無法辨識的網址 | `/tags/conference/` | - | - |
| `tags` | Google 無法辨識的網址 | `/tags/di/` | - | - |
| `tags` | Google 無法辨識的網址 | `/tags/ef-core/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/handling/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/logging/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/postgresql/` | - | - |
| `tags` | 已找到 - 目前尚未建立索引 | `/tags/retrospective/` | - | - |
