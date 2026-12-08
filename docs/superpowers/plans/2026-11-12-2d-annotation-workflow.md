# 2D 標註流程 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 標註人員從選資料集、逐個 rally 修正 2D 並標記完成，到匯出和上傳格式一致的 2D＋3D 球資料，整個流程都在系統內完成。

**Architecture：**
- 後端新增 `rally_2d_reviews` 表和完成狀態 API，資料集清單多回完成數，另有一個匯出端點：接收前端算好的 3D 點，產生 2D CSV、npy 和 `export_info.csv`，打包成 zip。
- 前端把「顯示用 3D 軌跡」的計算從 hook 抽成純函式，畫面和匯出共用。另外新增 rally 完成列、資料集進度和匯出視窗。

**Tech Stack：** FastAPI、SQLAlchemy、numpy、unittest（SQLite in-memory）；React 18、Zustand、`node --test`。

**Spec：** `docs/superpowers/specs/2026-11-12-2d-annotation-workflow-design.md`

## Global Constraints

- 在新分支 `feat/2d-annotation-workflow` 上實作，從 `refactor/perf-and-cleanup` 目前的 HEAD 開分支。
- 進 repo 的程式碼、註解、文件不可出現本機絕對路徑或個人資料夾名稱。
- 不做全檔格式化。搬移程式碼時只搬、不重排，沿用各檔案原本的風格（例如 `dataset_upload.py` 的展開寫法、`ball2d_corrections.py` 的緊湊寫法）。
- 不改 `Rally.status` 的資料與寫入。
- 介面文字一律用繁體中文。錯誤顯示在元件旁邊，新程式碼不要用 `alert`。
- 後端測試照 `backend/tests/test_ball2d_corrections.py`：`unittest`、`sqlite+pysqlite:///:memory:`、BigInteger 用 `@compiles` 轉 INTEGER、直接呼叫路由函式並傳 `db=`。在 `backend/` 執行 `python -m pytest`。
- 前端只有純函式寫單元測試，檔案放 `frontend/src/utils/*.test.js`，在 `frontend/` 執行 `node --test src/utils/*.test.js`。
- 門檻預設值是 `DEFAULT_CONSISTENCY_THRESHOLD_PX = 12`，從 `reviewQueue.js` 匯入，不要另外寫死。
- localStorage 的 key 一律用 `badminton3d.` 開頭。讀寫都包 try/catch，失敗時照沒有存過的情況處理。

## Review Focus

1. **選取範圍不是整個 rally**：使用者用 I/O 拉了自訂範圍時，待修格數算的是那個範圍。這時「標記完成」不能按，並提示「選取範圍不是整個 rally」。這條的測試在 Task 3 的 `canMarkDone`。
2. **請求還沒回來就切換了資料集**：標記完成或撤銷的回應晚到時，不可以寫進新資料集的狀態。這條的測試在 Task 3 的 `applyReview` / `removeReview`。
3. **舊資料集沒有 Score**：舊資料集的 `score_label` 是空字串，沒辦法產生 `{Score}.npy`。這種 rally 不寫 3D 檔，在 `export_info.csv` 的 `Note` 欄註明原因，2D 照常匯出。這條的測試在 Task 8。
4. **match 編號亂填**：空白、負數、小數、非數字都不能匯出，按鈕停用。這條的測試在 Task 9 的 `parseMatchNumber`。
5. **單一 rally 的 3D 算失敗**：那個 rally 送空的 `points`，匯出繼續做，完成後列出哪些 rally 沒有 3D。這條的測試在 Task 9 的 `buildExportPayload`。

---

### Task 1：完成狀態的資料表與 API

**Files:**
- Modify: `backend/app/models.py`（在 `BallPosition2DCorrection` 後面新增 model）
- Create: `backend/app/rally_reviews.py`
- Modify: `backend/app/main.py`（include router）
- Test: `backend/tests/test_rally_reviews.py`

**Interfaces:**
- Produces（model）：`RallyReview`，`__tablename__ = "rally_2d_reviews"`，欄位：
  - `rally_id`：Integer，主鍵，`ForeignKey("rallies.id", ondelete="CASCADE")`
  - `match_id`：Integer，`ForeignKey("matches.id", ondelete="CASCADE")`，`index=True`
  - `remaining_frames`：Integer
  - `threshold_px`：Float
  - `completed_at`：DateTime，`default=datetime.utcnow`
- Produces（API）：
  - `RallyReviewPayload(BaseModel)`：`remaining_frames: int = Field(ge=0)`、`threshold_px: float = Field(gt=0, allow_inf_nan=False)`
  - `list_rally_reviews(match_id: int, db) -> {"reviews": [review_dict]}`，對應 `GET /matches/{match_id}/rally-reviews`
  - `save_rally_review(match_id: int, rally_id: int, payload: RallyReviewPayload, db) -> review_dict`，對應 `PUT /matches/{match_id}/rallies/{rally_id}/review`
  - `delete_rally_review(match_id: int, rally_id: int, db) -> {"rally_id": int, "deleted": bool}`，對應 `DELETE /matches/{match_id}/rallies/{rally_id}/review`
  - `review_dict` 的格式：`{"rally_id", "remaining_frames", "threshold_px", "completed_at"}`，其中 `completed_at` 是 ISO 字串

- [ ] **Step 1：寫失敗的測試** `test_rally_reviews.py` 的 `RallyReviewApiTest`。`setUp` 建兩場 match，各有 rally（match A 有 rally 100–200 和 300–400）。
  - `test_put_creates_then_overwrites`：PUT (5, 12.0) 後再 PUT (2, 20.0)。`list_rally_reviews` 只回一筆，內容是 `remaining_frames == 2`、`threshold_px == 20.0`，`completed_at` 比第一次晚或相同。
  - `test_delete_reopens_and_is_idempotent`：PUT 後 DELETE，回傳 `deleted is True`，清單變空；再 DELETE 一次，回傳 `deleted is False`，不丟例外。
  - `test_rally_of_other_match_is_404`：用 match B 的 rally 呼叫 match A 的 PUT 和 DELETE，都丟 `HTTPException`，`status_code == 404`。不存在的 match 也是 404。
  - `test_payload_validation`：`RallyReviewPayload(remaining_frames=-1, threshold_px=12)`、`(0, 0)`、`(0, float("inf"))` 都丟 `pydantic.ValidationError`。
- [ ] **Step 2：執行測試，確認失敗。** 在 `backend/` 執行 `python -m pytest tests/test_rally_reviews.py -v`，預期失敗：ImportError，找不到 `app.rally_reviews`。
- [ ] **Step 3：實作 model 與 router。** 寫法照 `ball2d_corrections.py`：用 `_require_match` 的方式找 match；rally 用 `db.get(Rally, rally_id)` 取得，並檢查 `rally.match_id == match_id`；覆蓋時把 `completed_at` 更新成 `datetime.utcnow()`。然後在 `main.py` 照現有順序 `include_router`。
- [ ] **Step 4：執行測試，確認通過。** 跑同一個指令，預期全部 PASS；再跑整個 `python -m pytest`，原本的測試也要全部通過。
- [ ] **Step 5：Commit。** 訊息：`feat: store per-rally 2D review completion`

### Task 2：資料集清單的完成數與刪除資料集

**Files:**
- Modify: `backend/app/dataset_upload.py`：`list_datasets`（目前約第 3566 行起）、`delete_dataset`（目前約第 3677 行起）
- Test: `backend/tests/test_rally_reviews.py`（新增 `DatasetReviewCountTest`）

**Interfaces:**
- Consumes：Task 1 的 `RallyReview`
- Produces：`GET /datasets` 每個 dataset 多一個 `review_done_count: int`

- [ ] **Step 1：寫失敗的測試**
  - `test_list_datasets_reports_review_done_count`：match A 有 3 個 rally、其中 2 個完成，match B 有 0 個完成。`list_datasets(db=...)` 裡 A 的 `review_done_count == 2`、B 的是 0。如果 `list_datasets` 會讀資料集資產或 manifest，就用 `unittest.mock.patch` 把相關讀取換成空結果。
  - `test_delete_dataset_removes_reviews`：`unittest.mock.patch("app.dataset_upload.remove_match_assets", return_value=False)` 之後呼叫 `delete_dataset(match_a_id, db=...)`，`RallyReview` 裡已沒有 `match_id == A` 的資料，B 的紀錄還在。
- [ ] **Step 2：執行測試，確認失敗。** 預期失敗訊息：`KeyError 'review_done_count'`，以及刪除後紀錄仍存在。
- [ ] **Step 3：實作。**
  - `list_datasets` 用和 `rally_count` 相同的 count 寫法加上 `review_done_count`。
  - `delete_dataset` 在刪除 `Rally` 之前，用和其他表相同的 `.delete(synchronize_session=False)` 寫法刪除 `RallyReview`。
  - `counts` 加 `"rally_reviews"`。
  - import 加上 `RallyReview`。
- [ ] **Step 4：執行測試，確認通過。** 跑 `python -m pytest`，預期全部 PASS。
- [ ] **Step 5：Commit。** 訊息：`feat: report review progress per dataset and clean it up on delete`

### Task 3：前端進度純函式

**Files:**
- Create: `frontend/src/utils/rallyProgress.js`
- Test: `frontend/src/utils/rallyProgress.test.js`

**Interfaces（全部是純函式；`reviews` 的型別是 `Map<rallyId, review>`）：**
- `findNextUndoneRally(rallies, reviews, currentRallyId) -> rally | null`：依 `start_frame` 排序。從目前 rally 的下一個往後找，找不到再從頭找到目前 rally 為止（不含目前 rally）。`currentRallyId == null` 時從頭找。
- `findFirstUndoneRally(rallies, reviews) -> rally | null`
- `countDone(rallies, reviews) -> { done, total }`：只計算屬於 `rallies` 的紀錄。
- `canMarkDone({ rally, rangeStart, rangeEnd, queueStatus }) -> { ok: boolean, reason: string | null }`：`queueStatus !== 'ready'` 時 reason 是「待修清單計算中」；範圍和 rally 的起訖不同時 reason 是「選取範圍不是整個 rally」。
- `applyReview(state, matchId, review) -> state`、`removeReview(state, matchId, rallyId) -> state`：`state` 的格式是 `{ matchId, byRallyId: Map }`。`matchId !== state.matchId` 時回傳原本的 state（同一個物件），否則回傳新的 Map。
- `compareByProgress(a, b) -> number`：比較兩個 dataset。完成比例 `review_done_count / rally_count`（`rally_count` 為 0 時當成 1）由低到高；比例相同時，`created_at` 由新到舊。
- `rallyStyleKey(rally, reviews) -> string`：有完成紀錄時回 `'verified'`，否則回 `rally.status`。

- [ ] **Step 1：寫失敗的測試**，照 `reviewQueue.test.js` 的寫法：`import test from 'node:test'`、`assert`。每個函式至少一個測試，以下案例必須有：
  - `findNextUndoneRally`：全部完成時回 `null`；只剩最後一個；目前已完成時往後找；往後沒有時從頭找到第 1 個；`currentRallyId` 為 `null`；輸入的 rally 順序打亂仍依 `start_frame` 排序。
  - `countDone`：`reviews` 裡有不屬於 `rallies` 的 id，不算進 `done`。
  - `canMarkDone`：範圍等於 rally 時 ok；範圍是 rally 的一部分時，reason 是「選取範圍不是整個 rally」；`queueStatus` 是 `'loading'` 時不能按。
  - `applyReview`：`matchId` 不同時回傳同一個 state 物件（用 `assert.equal` 比對）。
  - `compareByProgress`：`[1/2, 0/3, 3/3, 0/0]` 排序後的順序是 `0/3、1/2、0/0、3/3`，因為 `0/0` 當成 1，但它的 `created_at` 比 `3/3` 新。
- [ ] **Step 2：執行測試，確認失敗。** 在 `frontend/` 執行 `node --test src/utils/rallyProgress.test.js`，預期 FAIL：找不到模組。
- [ ] **Step 3：實作 `rallyProgress.js`。** 不可以 import React 或 store。
- [ ] **Step 4：執行測試，確認通過。** 跑 `node --test src/utils/*.test.js`，預期全部 PASS。
- [ ] **Step 5：Commit。** 訊息：`feat: pure helpers for rally review progress`

### Task 4：完成狀態載入、跳到未完成的 rally、Timeline 顏色

**Files:**
- Modify: `frontend/src/api.js`（加在 `getBall2DCorrections` 附近）
- Modify: `frontend/src/store.js`
- Modify: `frontend/src/App.jsx`（matchId 改變時載入資料的 effect，約第 206 行起）
- Modify: `frontend/src/utils/useRallyNavigation.js`
- Modify: `frontend/src/utils/drawTimeline.js`（約第 471 行）、`frontend/src/components/TimelinePanel.jsx`（約第 949 行、傳給 `drawTimeline` 的參數）

**Interfaces:**
- Consumes：Task 1 的 API；Task 3 的 `applyReview`、`removeReview`、`findFirstUndoneRally`、`rallyStyleKey`
- Produces：
  - `api.listRallyReviews(matchId) -> { reviews }`
  - `api.saveRallyReview(matchId, rallyId, { remaining_frames, threshold_px }) -> review`
  - `api.deleteRallyReview(matchId, rallyId)`
  - store：`rallyReviews: { matchId: null, byRallyId: new Map() }`、`setRallyReviews(matchId, list)`
  - store：`markRallyDone(rallyId, remainingFrames, thresholdPx): Promise<review>`、`reopenRally(rallyId): Promise<void>`。兩者都在呼叫前記下 `matchId`，用 `applyReview` / `removeReview` 寫回；失敗時丟出錯誤，state 不變。
  - `useRallyNavigation` 多回傳 `goToRally(rallyId)`：用既有的 `goToRallyByIndex` 跳轉。

- [ ] **Step 1：加上 api 和 store。** `resetTrajCache` 一起把 `rallyReviews` 重設成 `{ matchId: null, byRallyId: new Map() }`。
- [ ] **Step 2：App.jsx 載入完成狀態並跳轉。** 在 `setTimelineData(timeline)` 之後：
  1. `await api.listRallyReviews(matchId)`，接著 `setRallyReviews(matchId, list)`；
  2. 呼叫 `findFirstUndoneRally(timeline.rallies, byRallyId)`，全部完成時改用依 `start_frame` 排序後的第一個 rally；
  3. 照 `goToRallyByIndex` 的做法跳過去：`setSelectionRange`、`setCurrentTime`、`setActiveItem('rally', id)`。

  如果 `listRallyReviews` 失敗，只 `console.error`，不跳轉，也不擋其他資料載入。
- [ ] **Step 3：rally 顏色改用完成狀態。** `drawTimeline` 新增參數 `rallyReviews`（Map），第 471 行改用 `RALLY_STYLES[rallyStyleKey(r, rallyReviews)]`；`TimelinePanel` 的 `rallyStatusColor` 用同一個規則。
- [ ] **Step 4：在瀏覽器確認。**
  - 用 `.claude/launch.json` 的設定開前端，後端照 README 用 docker compose 啟動。
  - 用 `curl -X PUT` 對 `/matches/{id}/rallies/{rid}/review` 送 `{"remaining_frames":0,"threshold_px":12}`，讓前 2 個 rally 變成完成。
  - 重新整理後，預期：自動跳到第 3 個 rally；前 2 個 rally 在 Timeline 上是綠色；console 沒有錯誤。
- [ ] **Step 5：執行測試。** 跑 `node --test src/utils/*.test.js`，預期 PASS。另外執行 `node node_modules/vite/bin/vite.js build`，預期 build 成功。這台環境 `npm run build` 會 exit 127，所以直接呼叫 vite。
- [ ] **Step 6：Commit。** 訊息：`feat: load rally review state, open datasets at the first unfinished rally`

### Task 5：Timeline 上方的完成列

**Files:**
- Create: `frontend/src/components/RallyReviewBar.jsx`
- Modify: `frontend/src/components/TimelinePanel.jsx`（換掉約第 979–987 行的 `R{rally_index}` 小方塊）

**Interfaces:**
- Consumes：Task 3 的 `canMarkDone`、`countDone`、`findNextUndoneRally`；Task 4 的 `markRallyDone`、`reopenRally`、`goToRally`；既有的 `useReviewQueue(true)`（用 `frames.length` 和 `threshold`）、`useRallyFrameRange()`
- Produces：`<RallyReviewBar currentRally fps />`

- [ ] **Step 1：實作 `RallyReviewBar`。** 文字照 spec 5.4：
  - 未完成：`R12　待修 5 格（> 12 px）　[標記完成]　[下一個未完成 ▶]　進度 12/86`
  - 已完成：`✓ R12　已完成：剩 3 格 @ 12 px　[撤銷]　[下一個未完成 ▶]　進度 13/86`
  - 全部完成：把「下一個未完成」換成文字「全部完成，可以匯出」

  其他規則：
  - 待修格數只計算落在 `currentRally` 起訖內的 `frames`。
  - `canMarkDone` 不 ok 時，按鈕停用，並用 `title` 顯示 reason。
  - 按「標記完成」成功後，用 `findNextUndoneRally` 找下一個再 `goToRally`；沒有下一個就停在原地。
  - 請求進行中，按鈕停用。
  - 錯誤用紅字顯示在按鈕右側，下一次操作時清掉。
  - 保留原本小方塊的 `hidden lg:flex` 響應式行為，以及顯示秒數的寫法。
- [ ] **Step 2：在瀏覽器確認。**
  - 標記完成後，自動跳到下一個未完成的 rally，進度 +1，Timeline 變綠。
  - 按撤銷，回到未完成。
  - 用 `I`／`O` 拉一段比 rally 短的範圍，「標記完成」停用，`title` 是「選取範圍不是整個 rally」。
  - 把後端停掉再按，按鈕旁出現錯誤，狀態沒有改變。
- [ ] **Step 3：Build。** 執行 `node node_modules/vite/bin/vite.js build`，預期成功。
- [ ] **Step 4：Commit。** 訊息：`feat: rally review bar with mark-done, reopen and next-unfinished`

### Task 6：資料集清單的進度、記住上次開的資料集

**Files:**
- Modify: `frontend/src/components/DatasetBrowser.jsx`（`SORT_OPTIONS`、`sortDatasets`、dataset 列約第 984 行附近）
- Modify: `frontend/src/store.js`（`matchId` 初始值、`setMatchId`）

**Interfaces:**
- Consumes：Task 2 的 `review_done_count`；Task 3 的 `compareByProgress`
- Produces：localStorage key `badminton3d.lastMatchId`

- [ ] **Step 1：DatasetBrowser 加進度欄和排序。**
  - 在 rally 數旁新增「2D 標註進度」：`{done} / {total}` 加一條細進度條；全部完成顯示「✓ 已完成」；`rally_count` 是 0 時顯示「—」。
  - `SORT_OPTIONS` 新增 `{ key: 'progress', label: '進度（未完成優先）' }`，`sortDatasets` 遇到這個 key 時用 `compareByProgress` 排序。
- [ ] **Step 2：記住上次開的資料集。** `store.js` 的 `matchId` 初始值讀 `badminton3d.lastMatchId`，讀到的必須是整數，否則用 `null`；`setMatchId` 同時寫入（`null` 時移除）。`DatasetBootstrap` 不用改：它本來就是「目前的 id 還在清單裡就保留，不在就開第一個」。
- [ ] **Step 3：在瀏覽器確認。** 切到第 2 個資料集再重新整理，預期仍是第 2 個。打開清單，預期看到進度欄；選「進度（未完成優先）」後，未完成的排前面。
- [ ] **Step 4：Build 和 Commit。** build 成功後 commit，訊息：`feat: dataset progress column and reopen the last dataset`

### Task 7：把顯示用 3D 軌跡的計算抽成純函式

**Files:**
- Create: `frontend/src/utils/rallyTrace.js`
- Modify: `frontend/src/utils/useRallyBallData.js`（第 1–487 行之間要搬的部分）
- Modify: `frontend/src/utils/usePairwiseBallPoints.js`（export 兩個 fetcher）
- Test: `frontend/src/utils/rallyTrace.test.js`、`frontend/src/utils/__fixtures__/rallyTrace.snapshot.json`

**Interfaces:**
- Produces（`rallyTrace.js`，不 import React、store）：
  - 從 `useRallyBallData.js` **原樣搬過來**：`buildPure2DTrace`，以及它和下面各步驟用到的常數與 helper（`collectRangePoints`、`isInsideCourt`、`MIN_PAIRWISE_PAIRS`、`EXTRA_VIEW_LEVELS`、`SMOOTHING_LEVELS`、`PAIRWISE_FLIGHT_OPTIONS`、`PURE_FILL_GAP`、`PURE_EXTRAPOLATE_FRAMES`），全部 export。
  - 每個步驟一個函式，函式內容就是原本 `useMemo` 裡的程式碼：
    - `selectPairwisePoints(rawPoints)`
    - `selectTwoCameraPoints(rawPoints)`
    - `buildProjectionByCamera(cameras)`
    - `buildSingleViewObservations(labels, rawPoints, projectionByCamera)`
    - `selectDetectionPoints({ pure, extraViews, pairwisePoints, twoCameraPoints })`
    - `buildFlightPath({ pairwiseStatus, detectionPoints, pairwisePoints, points, fps })`
    - `buildTrace({ repairMode, trajectorySource, pairwiseStatus, extraViews, twoCameraPoints, singleViewObservations, pairwisePoints, flightPath, fps, physicsModel, smoothingLevel, startFrame, endFrame, points })`
  - `computeRallyTrace({ trajByFrame, rawPairwisePoints, labels, cameras, fps, startFrame, endFrame, settings: { trajectorySource, smoothingLevel, extraViewLevel, physicsModel } }) -> { final, mode }`：依序呼叫上面各步驟，`repairMode` 固定 `false`，`pairwiseStatus` 固定 `'ready'`，`labels` 的格式是 `{ status: 'ready', points }`。
- Produces（`usePairwiseBallPoints.js`）：
  - `export async function fetchPairwiseBallPoints(matchId, startFrame, endFrame, source)`：就是 `consensusCache` 原本的 fetcher，`consensusCache` 改成用它。回傳值就是 hook 裡 `pairwise.points` 拿到的那份資料，直接當成 `computeRallyTrace` 的 `rawPairwisePoints`。
  - `export async function fetchRangeLabels(...)`：原本的函式，加上 `export`。

- [ ] **Step 1：先存基準結果。**
  - 把 `useRallyBallData.js` 裡的 `buildPure2DTrace` 加上 `export`，**其他都不動**。
  - 寫 `rallyTrace.test.js` 的 `test('buildPure2DTrace 輸出和基準一致')`：用 `simulateGaps.test.js` 的 `fly()` 寫法造一段 2 次擊球、中間有 6 格空檔的 pairwise 觀測，`flightPath` 用 `buildBallFlightPath(points, 50, PAIRWISE_FLIGHT_OPTIONS)` 加上 `fromPairwise: true`。分別跑 `physicsModel` 為 true／false、`smoothingLevel` 為 0／2 共 4 種組合。
  - 基準檔 `__fixtures__/rallyTrace.snapshot.json` 不存在，或環境變數 `UPDATE_SNAPSHOT=1` 時，把結果寫進去；其他時候都用 `assert.deepStrictEqual` 和基準檔比對。
  - 跑一次產生基準檔，然後 commit：`test: snapshot the pure-2D trace before extracting it`
- [ ] **Step 2：搬移。** 把上面列的內容搬到 `rallyTrace.js`；`useRallyBallData.js` 改成 import，每個 `useMemo` 裡呼叫對應的步驟函式，**依賴陣列一字不改**。測試的 import 改成指向 `rallyTrace.js`。
- [ ] **Step 3：加 `computeRallyTrace` 的測試。** `test('computeRallyTrace 和逐步呼叫的結果相同')`：用同一份 fixture，比對 `computeRallyTrace(...).final` 和依序手動呼叫各步驟的 `buildTrace(...).final`，兩者要 `deepStrictEqual`。另外驗證 `trajectorySource: 'ball_traj'` 時，回傳的是 `collectRangePoints(trajByFrame, ...)`。
- [ ] **Step 4：執行測試。** 跑 `node --test src/utils/*.test.js`，預期全部 PASS，基準檔沒有任何變動（`git diff --exit-code` 沒有輸出）。
- [ ] **Step 5：在瀏覽器確認。** 選同一個 rally，搬移前後各截一張 3D 場景圖，並記下下方說明列在 5 個 frame 的文字，前後要相同。
- [ ] **Step 6：Commit。** 訊息：`refactor: extract the displayed 3D trace into pure functions`

### Task 8：後端匯出端點

**Files:**
- Modify: `backend/app/ball2d_corrections.py`：把 `export_corrected_ball_2d` 裡寫出各 rally CSV 的迴圈抽成函式
- Create: `backend/app/annotated_export.py`
- Modify: `backend/app/main.py`
- Test: `backend/tests/test_annotated_export.py`

**Interfaces:**
- Produces（`ball2d_corrections.py`）：`write_corrected_ball_2d(zipped: zipfile.ZipFile, db, match_id: int, number: int, prefix: str = "") -> None`。原本的端點改成呼叫它、`prefix=""`，輸出逐位元組不變（既有測試必須照樣通過）。
- Produces（`annotated_export.py`）：
  - `ExportSettings(BaseModel)`：`trajectory_source: str`、`smoothing_level: int`、`extra_view_level: int`、`physics_model: bool`、`ball_2d_source: str`
  - `ExportRally(BaseModel)`：`rally_id: int`、`points: list[tuple[int, float, float, float]]`，座標不可是 inf 或 nan
  - `AnnotatedExportPayload(BaseModel)`：`match_number: int = Field(ge=0)`、`settings: ExportSettings`、`rallies: list[ExportRally]`
  - `export_annotated(match_id: int, payload: AnnotatedExportPayload, db) -> Response`，對應 `POST /matches/{match_id}/export/annotated`，回傳 `application/zip`，檔名 `match{match_number}_annotated.zip`
- zip 內容照 spec 第 6 節：
  - 2D 用 `write_corrected_ball_2d(..., prefix="ball-2d/")`
  - `ball/{score_label}.npy` 是 `float64 (N,3)`、`ball-mask/{score_label}.npy` 是 `int64 (N,)`，`N = end_frame - start_frame + 1`
  - `export_info.csv` 的欄位依序是 `Rally, Score, Start, End, Completed, CompletedAt, RemainingFrames, ThresholdPx, Points3D, TrajectorySource, SmoothingLevel, ExtraViewLevel, PhysicsModel, Ball2DSource, MatchNumber, ExportedAt, Note`
  - `Note` 是 spec 之外新增的欄位，用來記錄 Review Focus 第 3 點的原因

- [ ] **Step 1：寫失敗的測試** `test_annotated_export.py`。`setUp` 建 1 場 match、3 個 rally：
  - R1：`score_label "1_01_00"`，100–104，有完成紀錄
  - R2：`"1_01_01"`，200–203，沒有完成紀錄
  - R3：`score_label ""`，300–302

  每個 rally 都有一些 `BallPosition2D`。測試項目：
  - `test_zip_layout`：zip 的檔名清單包含 `ball-2d/rally1/view0/v3/match17_1_100_104_view0_ball.csv`、`ball/1_01_00.npy`、`ball-mask/1_01_00.npy`、`export_info.csv`，**不含** `ball/.npy`。
  - `test_npy_shape_dtype_and_frames`：R1 送 `points=[[100,1,2,3],[102,4,5,6]]`。`ball` 的形狀 `(5,3)`、dtype `float64`；`ball[2] == [4,5,6]`；`mask == [1,0,1,0,0]`、dtype `int64`。
  - `test_rally_without_points_has_empty_mask`：R2 沒有出現在 `rallies` 裡，它的 mask 全為 0、長度 4。
  - `test_rally_without_score_is_noted`：`export_info.csv` 裡 R3 那一列的 `Note` 不是空的，並且 R3 的 2D CSV 存在。
  - `test_export_info_rows`：R1 的 `Completed=1`，`RemainingFrames`、`ThresholdPx` 和完成紀錄相同；R2 的 `Completed=0`，這兩欄為空；設定欄位和 payload 相同。
  - `test_rejects_invalid_payload`：以下情況都丟 `HTTPException`，`status_code == 422`：frame 99 超出 R1 範圍、`rally_id` 屬於別場比賽、同一個 `rally_id` 出現兩次、同一個 rally 裡 frame 重複。
  - `test_round_trip_through_import`：把 zip 裡的 `ball/1_01_00.npy` 和 mask 寫到暫存資料夾，用 `dataset_upload.trajectory_rows(match_id, "1_01_00", 100, 50.0, ball_map, mask_map, warnings)` 讀回來。`ball_map` 和 `mask_map` 的格式照該函式讀取的 `{key: {"path": ...}}`。讀回的 `(frame, x, y, z)` 要等於送出的點。
- [ ] **Step 2：執行測試，確認失敗。** 執行 `python -m pytest tests/test_annotated_export.py -v`，預期 FAIL：ImportError。
- [ ] **Step 3：抽出 `write_corrected_ball_2d`。** 抽完後跑 `python -m pytest tests/test_ball2d_corrections.py -v`，預期 PASS。
- [ ] **Step 4：實作 `annotated_export.py`，並在 `main.py` 註冊。** 用 `np.save` 寫進 `io.BytesIO` 再放進 zip；CSV 沿用 `_csv_text`；`ExportedAt` 用 UTC ISO 字串。
- [ ] **Step 5：執行測試，確認通過。** 跑 `python -m pytest`，預期全部 PASS。
- [ ] **Step 6：Commit。** 訊息：`feat: export annotated 2D and displayed 3D in upload format`

### Task 9：前端匯出視窗

**Files:**
- Create: `frontend/src/utils/annotatedExport.js`
- Create: `frontend/src/components/ExportAnnotatedDialog.jsx`
- Modify: `frontend/src/api.js`、`frontend/src/components/TopBar.jsx`（`Export CSV` 旁）
- Test: `frontend/src/utils/annotatedExport.test.js`

**Interfaces:**
- Consumes：Task 7 的 `computeRallyTrace`、`fetchPairwiseBallPoints`、`fetchRangeLabels`；Task 8 的端點；Task 3 的 `countDone`
- Produces（`annotatedExport.js`，純函式）：
  - `parseMatchNumber(text) -> number | null`：只接受 `/^\d+$/`，回傳整數。
  - `exportSettingsFromStore(state) -> settings`：`{ trajectory_source: state.trajectoryDisplaySource, smoothing_level: state.displaySmoothingLevel, extra_view_level: state.extraViewLevel, physics_model: state.usePhysicsModel, ball_2d_source: 'corrected' }`
  - `buildExportPayload({ matchNumber, settings, results }) -> { payload, missingRallyIndexes }`：`results` 的格式是 `[{ rally, final | null, error | null }]`。有錯或沒有 `final` 的 rally 送 `points: []`，並把它的 `rally_index` 放進 `missingRallyIndexes`。點的格式是 `[frame, x, y, z]`，只保留 `[start_frame, end_frame]` 內、而且座標是有限數的點。
  - `matchNumberStorageKey(matchId) -> 'badminton3d.exportMatchNumber.' + matchId`
- Produces（api）：`api.exportAnnotated(matchId, payload) -> Blob`。用 fetch POST JSON；`!response.ok` 時用既有的 `parseResponse` 丟出錯誤；成功時回傳 `response.blob()`。

- [ ] **Step 1：寫失敗的測試** `annotatedExport.test.js`：
  - `parseMatchNumber`：`'17'` 回 17；`''`、`'-1'`、`'1.5'`、`'abc'`、`' 3'` 都回 `null`。
  - `buildExportPayload`：第 2 個 rally `error: new Error('x')`，結果它的 `points` 是 `[]`，`missingRallyIndexes` 是 `[2]`；範圍外的點和 `NaN` 會被濾掉。
  - `exportSettingsFromStore`：`ball_2d_source` 永遠是 `'corrected'`。
- [ ] **Step 2：執行測試，確認失敗。** 執行 `node --test src/utils/annotatedExport.test.js`，預期 FAIL：找不到模組。
- [ ] **Step 3：實作 `annotatedExport.js`，執行測試，確認通過。**
- [ ] **Step 4：實作 `ExportAnnotatedDialog`，並在 TopBar 加上「匯出標註結果」按鈕。** 視窗內容照 spec 5.7：
  - match 編號輸入框：預設讀 localStorage，沒有就用 matchId；`parseMatchNumber` 回 `null` 時「匯出」按鈕停用。
  - 設定摘要。
  - 未完成數大於 0 時，顯示「還有 N 個 rally 未完成，仍要匯出嗎？」。
  - 目前的 `ball2DSource` 不是 `'corrected'` 時，註明「3D 以修正後的 2D 計算，和目前畫面不同」。

  按「匯出」後：
  - 依 `start_frame` 逐個 rally 執行：`await fetchPairwiseBallPoints(matchId, s, e, 'corrected')`、`await fetchRangeLabels(matchId, s, e, 'corrected')`，再呼叫 `computeRallyTrace`。`labels` 傳 `{ status: 'ready', points: 標註陣列 }`，`trajByFrame`、`cameras`、`fps` 從 store 讀。每個 rally 包 try/catch，畫面顯示「計算 3D i / n」。
  - 有「取消」按鈕：用一個 ref 旗標中止迴圈，取消後不送出請求。
  - 算完後用 `buildExportPayload` 組 payload，呼叫 `api.exportAnnotated`，用 `URL.createObjectURL` 加 `<a download>` 下載，檔名 `match{n}_annotated.zip`。
  - 成功後把 match 編號存進 localStorage，並列出 `missingRallyIndexes`（「這些 rally 沒有 3D：R5、R9」）。
  - 失敗時在視窗內顯示錯誤。
- [ ] **Step 5：在瀏覽器確認。** 實際匯出一個資料集，解壓後確認：
  - 有 `ball-2d/`、`ball/`、`ball-mask/` 和 `export_info.csv`；
  - 任選一個 rally，用 numpy 讀 npy，形狀是 `(End-Start+1, 3)`；
  - 匯出中按取消，不會下載。
- [ ] **Step 6：執行測試和 build，然後 commit。** 跑 `node --test src/utils/*.test.js`，並 build 成功後 commit，訊息：`feat: export dialog for annotated 2D and 3D`

### Task 10：完整流程驗證

**Files:** 不新增檔案。發現問題就回到負責那段的 Task 修正。

- [ ] **Step 1：在瀏覽器實際走一次 spec 第 7 節的「手動驗證」：**
  1. 打開資料集，自動跳到未完成的 rally；
  2. 標記完成，跳到下一個；
  3. 撤銷；
  4. 打開資料集清單，進度正確；
  5. 匯出 zip；
  6. 用匯出的 `ball-2d/`、`ball/`、`ball-mask/`，加上原本的 `rally/`、`cameras/`，建立一個新資料集；
  7. 確認新資料集的 2D 標註和 3D 軌跡都匯入成功：建立畫面沒有錯誤，Timeline 有 3D 曲線，影片上有 2D 點。
- [ ] **Step 2：跑全部測試。** 後端 `python -m pytest`、前端 `node --test src/utils/*.test.js`，預期都 PASS。
- [ ] **Step 3：更新 README 的「操作說明」。** 新增一小節「標註流程：標記完成與匯出」，說明 Timeline 上方的完成列、資料集進度欄和「匯出標註結果」，然後 commit：`docs: describe the 2D annotation workflow`
