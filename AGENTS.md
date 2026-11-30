# Workspace Rules (`eandev.com`)

## ⛔ 內容修改禁令（務必遵守）

- **禁止直接修改文章內容（`src/content/blog/**`）**：本專案中的部落格文章檔案（包含 Markdown 內文、YAML frontmatter 以及文章目錄下的圖片資源）皆由外部寫作專案匯入／同步，屬於單向產物。
- **除非使用者明確指定例外，否則嚴禁修改、改寫、新增或刪除 `src/content/blog/**` 下的任何檔案**。
- **遇到文章層級的 SEO / GEO / 內容優化需求時**：僅產出「優化建議清單」（包含目標文章路徑、現況問題與建議修改文案），交由使用者或來源寫作專案處理，不在本 repository 直接改檔。

## ✅ 可修改範圍

- 網站版型、元件與頁面路由：`src/layouts/`、`src/components/`、`src/pages/`、`src/styles/`、`src/utils/`
- 專案設定與建置腳本：`astro.config.mjs`、`package.json`、`scripts/`、`.github/`
- 分析與營運文件：`docs/`

## 📝 Git 提交規範

- 所有的 commit 依原子性與 SRP 的原則，使用 `zh-tw` 進行 Conventional Commits。
