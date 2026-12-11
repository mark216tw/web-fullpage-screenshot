# 整頁截圖 Full Page Screenshot

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Chrome](https://img.shields.io/badge/Chrome-109%2B-4285F4.svg)](https://www.google.com/chrome/)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-34A853.svg)](https://developer.chrome.com/docs/extensions/develop/migrate)

一個以 Manifest V3 開發的 Chrome 擴充功能，可將目前網頁**從頭到尾完整擷取**成一張長截圖，並提供預覽、複製、縮放，以及 PNG / JPEG / WebP / PDF 匯出。所有處理皆在瀏覽器本機完成，不會上傳任何資料。

> A local-first Chrome extension that captures a full page screenshot, with preview, copy, and PNG / JPEG / WebP / PDF export.

---

## 功能特色

- **整頁擷取**：自動捲動頁面並拼接成長截圖，支援高度上限 30,000 CSS px。
- **可視區擷取**：只截取目前看到的網頁畫面，不會捲動頁面。
- **自動排除干擾**：偵測並收合常見廣告（Google Ads、Taboola、Outbrain 等），避免黏著式 header/footer 在每段重複出現。
- **Lazy-load 觸發**：擷取前先捲動一遍，讓延遲載入的內容先出現。
- **預覽視窗**：完成後自動開啟預覽頁，可縮放、拖曳平移、符合寬度或顯示全部。
- **最近截圖**：在本機保留最近 5 張，可重新開啟、個別刪除或清空紀錄。
- **多格式輸出**：複製到剪貼簿，或儲存為 PNG、JPEG、WebP、PDF（單頁長 PDF）。
- **可調整品質**：JPEG / WebP / PDF 可調整壓縮品質。
- **高解析度**：依螢幕 DPI 擷取；遇到瀏覽器畫布上限時自動等比縮小。
- **多語系**：內建繁體中文（預設）與英文介面。
- **完全本機**：無伺服器、無追蹤、無外部連線。

## 系統需求

- Google Chrome 109 或更新版本（或其他支援 Manifest V3 的 Chromium 瀏覽器）。
- Node.js 20+ 與 npm（僅開發與建置時需要）。

## 安裝方式

### 方式一：下載 Release 安裝（推薦給一般使用者）

1. 前往 [Releases](../../releases) 頁面，下載最新的 `web-fullpage-screenshot-vX.Y.Z.zip`。
2. 解壓縮到任意資料夾。
3. 開啟 Chrome，進入 `chrome://extensions`。
4. 開啟右上角的「開發人員模式」。
5. 點選「載入未封裝項目」，選擇解壓縮後的資料夾（內含 `manifest.json`）。

### 方式二：從原始碼建置

```bash
git clone https://github.com/mark216tw/web-fullpage-screenshot.git
cd web-fullpage-screenshot
npm install
npm run build
```

建置產物位於 `dist/`，依上述步驟 3–5 載入 `dist/` 資料夾即可。

## 使用方式

1. 開啟任意一般網頁。
2. 點擊工具列上的擴充功能圖示、按 `Alt+Shift+S`，或在頁面按右鍵選擇「整頁截圖」。若只需要目前畫面，可在頁面右鍵選單選擇「可視區截圖」。
3. 整頁擷取時，頁面右下角會顯示準備、擷取及產生圖片的進度；完成後自動開啟預覽分頁。
4. 在預覽頁中：
   - **複製**：將截圖複製到剪貼簿。
   - **儲存**：選擇 PNG / JPEG / WebP / PDF，並可調整品質。
   - **縮放**：使用按鈕、`Ctrl` / `⌘` + 滾輪縮放，放大後可按住滑鼠拖曳平移。
   - **最近截圖**：可開啟或管理本機的最近 5 張截圖。也可從擴充功能圖示的右鍵選單進入。
5. 準備頁面或擷取期間，在原分頁再按一次圖示或快捷鍵可**取消**擷取。

> 擷取期間請保持原分頁在前景。若切換分頁造成中止，可從提示頁返回原分頁再重試。預覽也會分別提示「底部未擷取」與「解析度降低」。

## 權限說明

| 權限 | 用途 |
| --- | --- |
| `activeTab` | 僅在使用者主動觸發時存取目前分頁。 |
| `scripting` | 注入用於量測、捲動與還原頁面的輔助腳本。 |
| `contextMenus` | 提供整頁、可視區截圖及最近截圖的右鍵入口。 |
| `clipboardWrite` | 將截圖複製到剪貼簿。 |

本擴充功能不要求 `host_permissions`，也不會將任何頁面內容或截圖傳送到外部伺服器。

## 技術架構

- **Manifest V3** Service Worker 負責協調擷取流程。
- `chrome.tabs.captureVisibleTab` 分段截圖，使用 `OffscreenCanvas` 拼接。
- 擷取結果以 `IndexedDB` 暫存（僅保留最近 5 筆），供預覽頁讀取。
- PDF 由內建的最小化產生器直接組裝，無第三方相依套件。
- 以 **Vite + TypeScript** 建置。

### 專案結構

```text
.
├─ public/                  # manifest、圖示、i18n 訊息（建置時複製到 dist）
├─ scripts/make-icons.mjs   # 產生擴充功能圖示
├─ src/
│  ├─ background/           # Service Worker 與注入頁面的腳本
│  ├─ lib/                  # IndexedDB 存取、PDF 產生器
│  └─ preview/              # 預覽頁 UI 與邏輯
├─ preview.html
└─ vite.config.ts
```

## 開發

```bash
npm install
npm run dev        # 監看模式建置
npm run build      # 型別檢查 + 正式建置
npm run typecheck  # 僅型別檢查
npm run icons      # 重新產生圖示
```

## 已知限制

- 無法擷取瀏覽器內建頁面（`chrome://`、擴充功能商店等受保護頁面）。
- 頁面高度超過 30,000 CSS px 時會被截斷。
- 受瀏覽器 canvas 尺寸/記憶體限制，極長頁面會自動降低輸出解析度。
- 部分使用複雜 WebGL 或跨來源 iframe 的頁面可能無法完整呈現。

## 授權

本專案採用 [MIT License](LICENSE) 授權。

Copyright (c) 2026 mark216tw
