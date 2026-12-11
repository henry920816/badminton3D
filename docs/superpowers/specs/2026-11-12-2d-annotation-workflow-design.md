# 2D 標註流程：從選擇資料集到匯出標註結果

日期：2026-11-12
狀態：設計已逐段確認，待審 spec

## 1. 目標與範圍

### 使用者與工作

- 使用者是學校找來的標註人員。
- 工作**只有修正 2D 羽球位置**：用現有的品質檢查、待修清單、2D 修正、確認 3D 等工具，把各相機的 2D 標註修到多視角一致。
- 擊球標註、3D 異常、rally 切分不在這次的範圍內。

### 要做到的事

1. 打開資料集清單時，看得出哪些資料集標完了、哪些還沒、各標到哪裡。
2. 打開資料集後，系統直接帶到下一個還沒完成的 rally。
3. 標註者手動標記「這個 rally 完成」，系統記下當時還剩幾格超過門檻，以及用的門檻。
4. 一場比賽標完後，可以匯出 2D 與 3D 球資料，格式和上傳時一致，解壓後能直接再上傳。

### 確定不做

| 項目 | 原因 |
| --- | --- |
| 分派工作、領取 rally | 分工方式還沒決定，先維持任何人都能開任何資料集 |
| 記錄是誰做的 | 不需要；沒有登入 |
| 共用門檻 | 門檻維持每個人在自己的時間軸上拖，只在標記完成時記下來 |
| 記住影片資料夾 | 影片維持每次手動選 |
| 部署、帳號、HTTPS | 這次不處理 |
| 完成狀態的歷史紀錄 | 撤銷再完成就直接覆蓋 |

## 2. 使用流程

1. 開網頁。系統打開**上次開的資料集**；那個資料集已被刪除時，才開清單裡的第一個。
2. 需要換資料集時，打開「切換資料集」。每個資料集顯示 `完成 rally 數 / rally 總數`，可以依「進度（未完成優先）」排序。
3. 選影片（維持現狀）。
4. 打開資料集時，系統跳到**第一個未完成 rally** 的起點；全部完成時停在第一個 rally。
5. 用待修清單修正這個 rally 的 2D。
6. 按「標記完成」。系統記下剩餘格數與門檻，然後跳到**下一個未完成 rally** 的起點。
7. 所有 rally 完成後，Timeline 上方顯示「全部完成，可以匯出」。
8. 按上方的「匯出標註結果」，下載一個 zip。

任何時候都可以撤銷某個 rally 的完成狀態，也可以在還有 rally 未完成時匯出（會先提醒）。

## 3. 資料模型

新表 `rally_2d_reviews`。有這一筆代表該 rally 已完成，刪掉就回到未完成。

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| `rally_id` | Integer，主鍵，FK → `rallies.id`，`ondelete="CASCADE"` | 每個 rally 最多一筆 |
| `match_id` | Integer，FK → `matches.id`，`ondelete="CASCADE"`，有索引 | 一次查整場比賽 |
| `remaining_frames` | Integer | 標記完成時，標註一致超過門檻的格數 |
| `threshold_px` | Float | 標記完成時用的門檻（px） |
| `completed_at` | DateTime | 標記完成的時間（UTC） |

- 這個專案沒有資料庫遷移。啟動時的 `Base.metadata.create_all` 會建立不存在的新表，但不會替既有的表加欄位，所以這裡用新表，而不是在 `rallies` 加欄位。既有資料庫重啟後端就能直接用。
- `Rally.status` 不動。

## 4. 後端 API

### 4.1 完成狀態

新檔案 `backend/app/rally_reviews.py`，寫法照 `ball2d_corrections.py`（`APIRouter`、`get_db`、pydantic 模型），在 `main.py` 註冊。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/matches/{match_id}/rally-reviews` | 回傳 `{"reviews": [{rally_id, remaining_frames, threshold_px, completed_at}, ...]}` |
| `PUT` | `/matches/{match_id}/rallies/{rally_id}/review` | body：`{remaining_frames: int ≥ 0, threshold_px: float > 0}`。有就覆蓋（`completed_at` 更新成現在），回傳該筆 |
| `DELETE` | `/matches/{match_id}/rallies/{rally_id}/review` | 刪除該筆；本來就沒有時也回成功（冪等） |

錯誤處理：

- match 不存在，或 rally 不屬於這場 match：404。
- body 數值不合法：422（交給 pydantic 檢查）。

### 4.2 資料集清單

`GET /datasets`（`dataset_upload.py` 的 `list_datasets`）每個資料集多回一個 `review_done_count`，也就是這場 `rally_2d_reviews` 的筆數。

### 4.3 刪除資料集

`DELETE /datasets/{match_id}` 目前是一張表一張表手動刪，要在刪除 `Rally` 之前加上刪除 `rally_2d_reviews`。

### 4.4 匯出標註結果

`POST /matches/{match_id}/export/annotated`，回傳 zip（`application/zip`），寫在新檔案 `backend/app/annotated_export.py`。

Request body：

```json
{
  "match_number": 17,
  "settings": {
    "trajectory_source": "pure2d",
    "smoothing_level": 2,
    "extra_view_level": 1,
    "physics_model": true,
    "ball_2d_source": "corrected"
  },
  "rallies": [
    { "rally_id": 123, "points": [[3162, 1.2, 0.8, -3.4], [3163, 1.25, 0.83, -3.3]] }
  ]
}
```

- `points` 的每一項是 `[全域 frame, x, y, z]`，也就是 3D 場景顯示的那一份。
- `settings` 只用來寫進 `export_info.csv`，後端不會依它重算。

驗證規則：

- `rally_id` 必須屬於這場比賽，否則回 422。
- frame 超出該 rally 的 `[start_frame, end_frame]`，或座標不是有限數，都回 422。
- 沒出現在 `rallies` 裡的 rally，仍會匯出 2D，3D 則當成整段沒有點。

zip 的內容見第 6 節。下載檔名是 `match{match_number}_annotated.zip`。

既有的 `GET /matches/{match_id}/traj2d/corrections/export` 保留不動。把它產生 2D CSV 的部分抽成函式，讓新的匯出共用。

## 5. 前端

### 5.1 狀態（`store.js`）

- `rallyReviews: Map<rallyId, review>`：載入資料集時呼叫 `GET /rally-reviews` 填入，切換資料集時清空（和 `ball2DCorrections` 同一處）。
- `markRallyDone(rallyId, remainingFrames, thresholdPx)`：呼叫 `PUT`，後端成功後才更新 Map。
- `reopenRally(rallyId)`：呼叫 `DELETE`，成功後才從 Map 移除。
- 兩個動作失敗時都丟出錯誤，由呼叫的元件顯示，狀態不變。
- `api.js` 新增上述三個 API 和匯出 API 的封裝。

### 5.2 資料集清單（`DatasetBrowser.jsx`）

- 每個資料集新增一欄「2D 標註進度」：`12 / 86` 加一條進度條；全部完成顯示「✓ 已完成」；`rally_count` 為 0 時顯示「—」。
- `SORT_OPTIONS` 新增「進度（未完成優先）」：先依完成比例由低到高排，同比例時依建立時間由新到舊。現有的分組不變。

### 5.3 記住上次開的資料集（`DatasetBootstrap.jsx`、`store.js`）

- 切換資料集時，把 match id 存進 `localStorage`，key 是 `badminton3d.lastMatchId`。讀寫都包 try/catch，讀不到就照現在的行為。
- 啟動時，如果記住的 id 還在資料集清單裡就打開它，否則開第一個。

### 5.4 rally 導覽與完成按鈕（`TimelinePanel.jsx`）

放在 Timeline 上方目前 rally 標示（`● R12`）的那一列：

- **未完成**：`● R12　待修 5 格（> 12 px）　[標記完成]　[下一個未完成 ▶]　進度 12/86`
- **已完成**：`✓ R12　已完成：剩 3 格 @ 12 px　[撤銷]　[下一個未完成 ▶]　進度 13/86`
- **全部完成**：「下一個未完成」改成文字「全部完成，可以匯出」。

規則：

- 待修格數和門檻來自現有的 `useReviewQueue`（`frames.length` 與 `threshold`），和時間軸上門檻線算的是同一份。`status` 不是 `ready` 時，「標記完成」不能按。
- 「標記完成」成功後，跳到下一個未完成 rally 的 `start_frame`，並把它設成目前選取的 rally（跳轉方式照 `useRallyNavigation`）。
- 標記完成後又修了那個 rally 的 2D，狀態仍維持已完成，不會自動撤銷。
- 錯誤訊息顯示在按鈕旁，不用 `alert`。

打開資料集時：等 `rallies` 和 `rallyReviews` 都載入後，跳一次到第一個未完成 rally 的起點。只在 `matchId` 改變後做這一次，之後完成狀態更新不會再觸發。

Timeline 的 rally 顏色：`drawTimeline.js` 原本用 `rally.status` 查 `RALLY_STYLES`，改成「有完成紀錄用 `verified`，否則用原本的 `rally.status`」。目前 rally 標示的小圓點也用同一個規則。

### 5.5 純函式（新檔 `frontend/src/utils/rallyProgress.js`）

- `findNextUndoneRally(rallies, reviews, currentRallyId)`：依 `start_frame` 排序，從目前 rally 的下一個往後找第一個未完成的；找不到就從頭找到目前 rally 為止；全部完成回 `null`。`currentRallyId` 為 `null` 時從頭找。
- `countDone(rallies, reviews)`：回傳 `{ done, total }`，只計算屬於 `rallies` 的紀錄。

### 5.6 抽出 3D 軌跡計算（`useRallyBallData.js`）

匯出要和畫面上的 3D 完全一致，所以把 `useRallyBallDataValue` 裡從「讀進來的資料」算到 `trace.final` 的部分（目前第 317～487 行：篩選重建點、單視角觀測、擊球偵測、`buildPure2DTrace`）搬成不依賴 React 的函式：

```js
// 純函式：輸入已經載入的資料與設定，回傳 { final, mode, flightPath, ... }
computeRallyTrace({
  trajPoints, pairwisePoints, labels, cameras,
  settings: { trajectorySource, smoothingLevel, extraViewLevel, physicsModel },
  fps, startFrame, endFrame,
})
```

- hook 改成先用原本的 hook 載入資料，再呼叫 `computeRallyTrace`，行為不變。
- 匯出則用 `api.getPairwiseBallPoints` 和取得 2D 標註的 API 載入每個 rally 的資料，再呼叫同一個函式。
- 載入資料用的參數（`source`、`cameraMaxDistance`、`thresholdPx`）要和 hook 載入時完全相同，只有 `source` 固定成 `corrected`（見 5.7）。所以把「這些參數怎麼決定」也抽成同一個函式，hook 和匯出都用它。
- 這一步**只搬移、不改邏輯**，也不重排既有程式碼。
- 匯出一律以 `repairMode = false` 計算。

### 5.7 匯出（`TopBar.jsx` 加按鈕，新元件 `ExportAnnotatedDialog.jsx`）

1. 上方工具列新增「匯出標註結果」，現有的 `Export CSV` 保留。
2. 按下後開一個小視窗，內容有：
   - match 編號輸入框：預設是 `localStorage` 裡這個資料集記過的值，沒有記過就用 match id；
   - 目前的軌跡設定摘要；
   - 未完成 rally 數，大於 0 時顯示「還有 N 個 rally 未完成，仍要匯出嗎？」；
   - 「匯出」按鈕。
3. 按「匯出」後，逐個 rally 呼叫 `computeRallyTrace`，畫面顯示「計算 3D 12 / 86」。單一 rally 算失敗時，那個 rally 送空的 `points`，並在完成後列出哪些 rally 沒有 3D。
4. 全部算完後呼叫 `POST /export/annotated`，收到的 zip 用 `Blob` 下載。成功後把 match 編號存進 `localStorage`，key 是 `badminton3d.exportMatchNumber.{matchId}`。
5. 計算或下載途中可以取消；取消後不送出請求。

**2D 來源**：3D 一律用「疊上修正」的 2D 計算（`ball_2d_source = corrected`），讓 zip 裡的 2D 和 3D 是同一份標註的結果。畫面目前切在「原始 2D」時，視窗會註明「3D 以修正後的 2D 計算，和目前畫面不同」。

## 6. 匯出格式

```text
match{m}_annotated.zip
├─ ball-2d/rally{r}/view{n}/v3/match{m}_{r}_{start}_{end}_view{n}_ball.csv
├─ ball/{Score}.npy
├─ ball-mask/{Score}.npy
└─ export_info.csv
```

### 2D：`ball-2d/`

- 沿用現有的 2D 匯出邏輯：原始 2D 疊上修正；每個 rally、每台相機一個檔案；欄位是 `Frame,Visibility,X,Y`；`Frame` 從 rally 起點算起，範圍是 `[0, end − start)`。
- 檔名中的 `m` 用 request 的 `match_number`。原始檔名裡的 `_calib` 沒有被保存，所以匯出的檔名不會有 `_calib`。

### 3D：`ball/{Score}.npy`、`ball-mask/{Score}.npy`

- 檔名用資料庫裡存的原始 Score（`Rally.score_label`），例如 `1_01_00.npy`。
- `ball`：`float64`，形狀 `(N, 3)`，`N = end_frame − start_frame + 1`，第 i 列是全域 frame `start_frame + i`。
- `ball-mask`：`int64`，形狀 `(N,)`。有點的格子是 1，其他是 0；沒有點的格子在 `ball` 裡填 0。
- 匯入時（`trajectory_rows`）只要求 ball 和 mask 長度相同，而且第 i 列就是 `Start + i`，所以 N 取 rally 的全長，再上傳時可以正確對回去。
- 3D 包含 `end_frame` 這一格，2D 不包含，兩者刻意不同：3D 場景顯示的範圍包含 `end_frame`（`useRallyFrameRange`）；2D 沿用現有匯出的範圍，不改既有行為。
- **座標系統**：
  - 上傳時，`ball/*.npy` 的值原樣存進 `ball_traj`，沒有做轉換。
  - 2D→3D 修復把三角化的結果直接寫進 `ball_traj`（`routers/traj2d_repair.py`），兩兩重建的點也在同一個座標系統。
  - 所以顯示用的 3D 不需要轉換，可以直接寫出。
  - 實作時用「軌跡來源 = ball_traj」匯出一次，做往返測試：匯出的 npy 在 mask=1 的格子，要和原本上傳的值相同。

### `export_info.csv`

每個 rally 一列：

| 欄位 | 說明 |
| --- | --- |
| `Rally` | `rally_index` |
| `Score` | 原始 Score |
| `Start`、`End` | 全域起訖 frame |
| `Completed` | 1 或 0 |
| `CompletedAt` | 完成時間，未完成時留空 |
| `RemainingFrames` | 標記完成時超過門檻的格數，未完成時留空 |
| `ThresholdPx` | 標記完成時的門檻，未完成時留空 |
| `Points3D` | 這個 rally 的 3D 有幾格有點 |
| `TrajectorySource`、`SmoothingLevel`、`ExtraViewLevel`、`PhysicsModel`、`Ball2DSource` | 匯出時的軌跡設定；每列都一樣，只是為了讓這份檔案單獨也看得懂 |
| `MatchNumber`、`ExportedAt` | 匯出時的 match 編號與時間 |

上傳時是依類別選資料夾，根目錄的 `export_info.csv` 不會影響再上傳。

## 7. 測試

### 後端（`backend/tests/test_rally_reviews.py`）

- `PUT` 新增、再 `PUT` 覆蓋、`DELETE` 撤銷、`DELETE` 不存在的紀錄仍成功。
- 用別場比賽的 rally 回 404；`remaining_frames < 0`、`threshold_px ≤ 0` 回 422。
- `GET /datasets` 的 `review_done_count` 正確。
- 刪除資料集後，`rally_2d_reviews` 也被清掉。
- `POST /export/annotated`：
  - zip 裡有 `ball-2d/`、`ball/`、`ball-mask/`、`export_info.csv`；
  - npy 的形狀、dtype、frame 對應正確；
  - 沒送 3D 的 rally，mask 全為 0；
  - frame 超出範圍、`rally_id` 不屬於這場比賽，都回 422；
  - 往返：用匯出的 ball/mask 跑 `trajectory_rows`，得到的點和送出的點一致。

### 前端（`node --test`）

- `rallyProgress.test.js`：全部完成、只剩最後一個、目前 rally 已完成時往後找、往後沒有就從頭找、`currentRallyId` 為 `null`、`countDone` 不計算不屬於這場比賽的紀錄。
- `computeRallyTrace` 抽出後，用固定的輸入資料比對抽出前後的 `final` 完全相同（抽出前先存一份結果當基準）。

### 手動驗證

在瀏覽器實際走一次：打開資料集 → 自動跳到未完成 rally → 標記完成 → 跳到下一個 → 撤銷 → 資料集清單的進度正確 → 匯出 zip → 用匯出的資料夾建立新資料集，確認 2D、3D 都正確匯入。

## 8. 實作順序

1. 後端：新表、完成狀態 API、資料集清單的完成數、刪除資料集，以及對應測試。
2. 前端：store、`rallyProgress.js`、Timeline 的完成按鈕與導覽、rally 顏色、打開資料集時跳到未完成的 rally。
3. 前端：資料集清單的進度與排序、記住上次開的資料集。
4. 前端：抽出 `computeRallyTrace`，加上抽出前後一致的測試。
5. 後端：`POST /export/annotated` 與測試；前端：匯出視窗。
6. 手動走完整個流程。
