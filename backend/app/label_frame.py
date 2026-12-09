"""2D 標註座標 ↔ 系統畫面座標。

有些相機的 2D 標註是在另一種拉直方式的畫面上做的（例如 3、4 號魚眼鏡頭），
跟影片區的影片（球場線拉直）對不上。這種相機在 projection.labelFrame 記錄：

    lens     標註畫面的拉直方式 [fx, fy, cx, cy, k1, k2, p1, p2, k3]：
             標註畫面 = 用這組參數把原始魚眼畫面拉直，輸出沿用同一個 fx, fy, cx, cy
    rawLens  鏡頭對原始魚眼畫面的實測標定

系統畫面就是 projection.intrinsic 描述的畫面。資料庫存系統畫面座標：
匯入 2D CSV 時換算過去，匯出時換算回標註座標，原始檔不動。
沒有 labelFrame 的相機座標不變。
"""

from __future__ import annotations

import math

import numpy as np

TOLERANCE = 1e-10  # 正規化座標，約 1e-7 px


class LabelFrameError(ValueError):
    pass


def _brown(points: np.ndarray, d: np.ndarray) -> np.ndarray:
    k1, k2, p1, p2, k3 = d
    x, y = points[:, 0], points[:, 1]
    r2 = x * x + y * y
    radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 ** 3
    return np.stack([
        x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x),
        y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y,
    ], axis=1)


def _unbrown(distorted: np.ndarray, d: np.ndarray) -> np.ndarray:
    """_brown 的反函數 (Newton 法)；解不出來的點回傳 NaN。"""
    k1, k2, p1, p2, k3 = d
    if not np.any(d):
        return distorted.copy()
    points = distorted.copy()
    for _ in range(50):
        x, y = points[:, 0], points[:, 1]
        r2 = x * x + y * y
        radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 ** 3
        slope = k1 + 2 * k2 * r2 + 3 * k3 * r2 * r2
        residual = _brown(points, d) - distorted
        a = radial + 2 * x * x * slope + 2 * p1 * y + 6 * p2 * x
        b = 2 * x * y * slope + 2 * p1 * x + 2 * p2 * y
        c = radial + 2 * y * y * slope + 6 * p1 * y + 2 * p2 * x
        det = a * c - b * b
        with np.errstate(divide="ignore", invalid="ignore"):
            step = np.stack([(c * residual[:, 0] - b * residual[:, 1]) / det,
                             (a * residual[:, 1] - b * residual[:, 0]) / det], axis=1)
        points = points - step
        if np.all(np.abs(step[np.isfinite(step)]) < TOLERANCE):
            break
    bad = ~np.all(np.isfinite(points), axis=1)
    bad |= np.linalg.norm(_brown(np.nan_to_num(points), d) - distorted, axis=1) > 1e-8
    points[bad] = np.nan
    return points


def _vector(value, name: str) -> np.ndarray:
    array = np.asarray(value, dtype=np.float64).reshape(-1)
    if array.size != 9 or not np.isfinite(array).all() or array[0] <= 0 or array[1] <= 0:
        raise LabelFrameError(f"labelFrame.{name} 必須是 9 個有效數字")
    return array


def label_frame(camera: dict | None) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
    """回傳 (標註畫面 lens, 原始畫面 rawLens, 系統畫面 intrinsic)；沒有設定時回傳 None。"""
    projection = (camera or {}).get("projection") or {}
    frame = projection.get("labelFrame")
    if not frame:
        return None
    return (_vector(frame.get("lens"), "lens"), _vector(frame.get("rawLens"), "rawLens"),
            _vector(projection.get("intrinsic"), "intrinsic"))


def _pixels_to_normalized(points, k):
    return (points - k[2:4]) / k[0:2]


def _normalized_to_pixels(points, k):
    return points * k[0:2] + k[2:4]


def to_display(camera: dict | None, points) -> np.ndarray:
    """標註座標 → 系統畫面座標，points 為 (N, 2)。"""
    points = np.asarray(points, dtype=np.float64).reshape(-1, 2)
    frame = label_frame(camera)
    if frame is None or not len(points):
        return points.copy()
    lens, raw_lens, display = frame
    raw = _normalized_to_pixels(_brown(_pixels_to_normalized(points, lens), lens[4:]), lens)
    ray = _unbrown(_pixels_to_normalized(raw, raw_lens), raw_lens[4:])
    return _normalized_to_pixels(_brown(ray, display[4:]), display)


def to_label(camera: dict | None, points) -> np.ndarray:
    """系統畫面座標 → 標註座標，points 為 (N, 2)。畫面邊緣換算不回去的點是 NaN。"""
    points = np.asarray(points, dtype=np.float64).reshape(-1, 2)
    frame = label_frame(camera)
    if frame is None or not len(points):
        return points.copy()
    lens, raw_lens, display = frame
    ray = _unbrown(_pixels_to_normalized(points, display), display[4:])
    raw = _normalized_to_pixels(_brown(ray, raw_lens[4:]), raw_lens)
    return _normalized_to_pixels(_unbrown(_pixels_to_normalized(raw, lens), lens[4:]), lens)


def convert_rows(camera: dict | None, rows: list[dict], *, to: str) -> list[dict]:
    """把 {visibility, x, y} 列表的可見點換算到系統畫面 (to='display') 或標註座標 (to='label')。

    看不見的點座標沒有意義，維持原值。回傳新的 dict，不改動輸入。
    """
    if label_frame(camera) is None:
        return [dict(row) for row in rows]
    convert = to_display if to == "display" else to_label
    visible = [i for i, row in enumerate(rows) if int(row["visibility"])]
    result = [dict(row) for row in rows]
    if not visible:
        return result
    converted = convert(camera, [[float(rows[i]["x"]), float(rows[i]["y"])] for i in visible])
    for i, (x, y) in zip(visible, converted):
        if not (math.isfinite(x) and math.isfinite(y)):
            frame = rows[i].get("frame")
            raise LabelFrameError(
                f"Cam {camera.get('index')} Frame {frame} 的 2D 座標 "
                f"({float(rows[i]['x']):.1f}, {float(rows[i]['y']):.1f}) 在畫面邊緣，無法換算座標")
        result[i]["x"], result[i]["y"] = float(x), float(y)
    return result
