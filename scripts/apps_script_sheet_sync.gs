/**
 * 免費免綁卡 Google Sheet 同步接收端（貼進「露營營區備選清單」→ 擴充功能 → Apps Script）
 * 部署方式：
 *   1. 打開 Google Sheet → 上方選單「擴充功能」→「Apps Script」
 *   2. 貼上此檔案全部內容，把下方 SYNC_SECRET 改成任意自訂密碼
 *   3. 點右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」
 *      - 執行身分：我（你的 Google 帳號）
 *      - 誰可以存取：所有人（由 SYNC_SECRET 驗證保護）
 *   4. 複製產出的 Web App URL，連同 SYNC_SECRET 存入 GitHub Repo Secrets：
 *      - SHEET_WEBHOOK_URL
 *      - SHEET_WEBHOOK_SECRET
 */

const SYNC_SECRET = "CHANGE_ME_TO_A_RANDOM_SECRET";

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || "{}");
    if (!SYNC_SECRET || SYNC_SECRET === "CHANGE_ME_TO_A_RANDOM_SECRET" || body.secret !== SYNC_SECRET) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unauthorized" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const tabName = body.tab || "營地總表";
    const rows = body.rows;
    if (!Array.isArray(rows) || rows.length < 2) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Invalid rows payload" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
    const numRows = rows.length;
    const numCols = rows[0].length;

    sheet.clearContents();
    sheet.getRange(1, 1, numRows, numCols).setValues(rows);
    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(3);
    sheet.getRange(1, 1, 1, numCols).setFontWeight("bold").setBackground("#244236").setFontColor("#f6f3ec").setWrap(true);
    if (numRows > 1) {
      sheet.getRange(2, 1, numRows - 1, numCols).setWrap(true).setVerticalAlignment("top");
      sheet.setRowHeights(2, numRows - 1, 118);
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: true, updated_rows: numRows - 1, cols: numCols }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
