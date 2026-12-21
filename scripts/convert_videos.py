r"""把原始影片轉成 badminton3D 影片區要用的版本：GOP 25、無 B 幀、固定幀率、無音訊，
魚眼鏡頭 (3、4 號) 拉直成球場線是直的畫面。

相機參數只讀 badminton3D 的 backend/app/default_cameras (可用 --cameras 換成別的資料夾)：
    Cam_n_intrinsic.npy     轉好的影片的內參 (畸變必須為 0)
    Cam_n_labelframe.npy    選用。第 2 列是鏡頭對原始魚眼畫面的實測標定，有這個檔才拉直
沒有 labelframe 的鏡頭直接轉檔，不改畫面。魚眼影片若是完整畫面等比例縮放，
自動縮放原始標定與輸出去畸變內參，保留影片解析度。預設標定為 1920x1200，
例如 1280x800 可直接轉檔；長寬比不同或裁切過的影片需要確認標定，不能直接套用。
資料集仍使用原本標定解析度及內參（預設 1920x1200），前端會按畫面比例顯示和換算座標。
說明見 docs/相機參數與2D標註座標換算_20261209.md。

用法 (在 badminton3D 資料夾):
    python scripts/convert_videos.py D:\videos\match20            轉這一場所有還沒轉的鏡頭
    python scripts/convert_videos.py D:\videos\match20 3 4        只轉 3、4 號

場次資料夾裡放原始影片 0.mp4 ~ 9.mp4，結果寫到 <場次>\g25_bf0\。已存在的結果會跳過，
中斷後重跑同一行指令就會接著轉剩下的鏡頭。

選項:
    --encoder qsv|x264   預設 qsv (Intel 內顯，快)；沒有 Intel 內顯用 x264 (CPU，較慢)
    --force              已經轉過的也重轉 (覆蓋)
    --limit 500 --out 某資料夾    測試用，只轉前 500 幀

需要 ffmpeg、ffprobe (在 PATH 上)，以及 Python 套件 numpy、opencv-python、tqdm。
"""
import argparse
import queue
import subprocess
import sys
import threading
from fractions import Fraction
from pathlib import Path

import cv2
import numpy as np
from tqdm import tqdm

DEFAULT_CAMERAS = Path(__file__).resolve().parents[1] / "backend" / "app" / "default_cameras"
OUT_NAME = "g25_bf0"
CALIB_SIZE = (1920, 1200)   # 鏡頭是在這個解析度下標定的


def source_videos(match_dir):
    """場次資料夾裡的原始影片 {鏡頭編號: 路徑}，只認檔名是純數字的 mp4。"""
    vids = {int(p.stem): p for p in match_dir.glob("*.mp4") if p.stem.isdecimal()}
    return dict(sorted(vids.items()))


def probe(path):
    """回傳 (寬, 高, fps 字串, 幀數)；讀不到 (例如檔案不完整) 會丟 RuntimeError。"""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height,r_frame_rate,nb_frames", "-of", "csv=p=0", str(path)],
                       capture_output=True, encoding="utf-8", errors="replace")
    try:
        w, h, fps, n = r.stdout.strip().split(",")[:4]
        Fraction(fps)
        return int(w), int(h), fps, int(n)
    except (ValueError, ZeroDivisionError):
        raise RuntimeError(f"讀不到影片資訊 {path}: {r.stderr.strip() or r.stdout.strip()}") from None


def load_camera(cameras_dir, cam):
    """回傳 (原始魚眼鏡頭標定 或 None, 輸出影片的內參)。"""
    path = cameras_dir / f"Cam_{cam}_intrinsic.npy"
    if not path.exists():
        raise RuntimeError(f"找不到內參 {path}")
    out_intr = np.load(path).astype(np.float64).ravel()
    if out_intr.size != 9 or np.any(out_intr[4:9]):
        raise RuntimeError(f"{path} 必須是 9 個數字、畸變係數為 0 (這是轉好的影片的內參)")
    frame_path = cameras_dir / f"Cam_{cam}_labelframe.npy"
    if not frame_path.exists():
        return None, out_intr
    frame = np.load(frame_path).astype(np.float64)
    if frame.shape != (2, 9):
        raise RuntimeError(f"{frame_path} 必須是 (2, 9)")
    return frame[1], out_intr


def scale_intrinsic(intr, source_size, target_size):
    """等比例縮放完整畫面的內參；畸變係數不變，不修改原始標定。"""
    sw, sh = source_size
    tw, th = target_size
    if min(sw, sh, tw, th) <= 0:
        raise RuntimeError("標定與影片解析度必須大於 0")
    if sw * th != sh * tw:
        raise RuntimeError(
            f"影片是 {tw}x{th}，標定是 {sw}x{sh}，長寬比不同；"
            "無法確定是否裁切，請使用正確的相機標定"
        )
    result = np.array(intr, dtype=np.float64, copy=True)
    sx, sy = tw / sw, th / sh
    result[:4] *= (sx, sy, sx, sy)
    return result


# ---------- ffmpeg ----------

def encode_args(fps, encoder):
    if encoder == "qsv":
        codec = ["-c:v", "h264_qsv", "-global_quality", "28", "-preset", "medium"]
    else:
        codec = ["-c:v", "libx264", "-crf", "20", "-preset", "medium", "-sc_threshold", "0"]
    return [*codec, "-g", "25", "-keyint_min", "25", "-bf", "0",
            "-fps_mode", "cfr", "-r", fps, "-movflags", "+faststart", "-an"]


def progress(total, desc):
    return tqdm(total=total, desc=desc, unit="f", dynamic_ncols=True, smoothing=0.05)


def run_plain(src, tmp, fps, total, limit, encoder, desc):
    """一般鏡頭: ffmpeg 直接轉。"""
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(src),
           *(["-frames:v", str(limit)] if limit else []),
           "-pix_fmt", "nv12", *encode_args(fps, encoder), "-progress", "pipe:1", str(tmp)]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, errors="replace")
    try:
        with progress(total, desc) as bar:
            for line in p.stdout:
                if line.startswith("frame="):
                    bar.update(int(line[6:]) - bar.n)
        if p.wait():
            raise RuntimeError(f"ffmpeg 失敗 (exit {p.returncode})")
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()


def undistort_maps(lens, out_intr, w, h):
    def luma(p):
        return np.array([[p[0], 0, p[2]], [0, p[1], p[3]], [0, 0, 1]])

    def chroma(p):
        # 色度平面 (w/2 x h/2)，4:2:0 left siting: 亮度座標 = (2u, 2v + 0.5)
        return np.array([[p[0] / 2, 0, p[2] / 2], [0, p[1] / 2, (p[3] - 0.5) / 2], [0, 0, 1]])

    d = lens[4:9]
    return (cv2.initUndistortRectifyMap(luma(lens), d, None, luma(out_intr), (w, h), cv2.CV_32FC1),
            cv2.initUndistortRectifyMap(chroma(lens), d, None, chroma(out_intr), (w // 2, h // 2), cv2.CV_32FC1))


def run_undistort(src, tmp, w, h, fps, total, limit, encoder, desc, lens, out_intr):
    """魚眼鏡頭: ffmpeg 解碼 -> cv2.remap -> ffmpeg 編碼。全程 NV12；讀 / 算 / 寫 三段用執行緒重疊執行。"""
    (my1, my2), (mc1, mc2) = undistort_maps(lens, out_intr, w, h)
    ysize = w * h
    frame = ysize * 3 // 2      # NV12 一幀 = Y + 交錯 UV (半解析度)

    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-threads", "0", "-i", str(src),
                            *(["-frames:v", str(limit)] if limit else []),
                            "-f", "rawvideo", "-pix_fmt", "nv12", "-"],
                           stdout=subprocess.PIPE, bufsize=frame * 4)
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "nv12",
                            "-s", f"{w}x{h}", "-r", fps, "-i", "-", *encode_args(fps, encoder), str(tmp)],
                           stdin=subprocess.PIPE, bufsize=frame * 4)
    q_in, q_out = queue.Queue(8), queue.Queue(8)

    def reader():
        while len(buf := dec.stdout.read(frame)) == frame:
            q_in.put(buf)
        q_in.put(None)

    def writer():
        broken = False
        while (fr := q_out.get()) is not None:      # 編碼器掛掉也要繼續取，否則主執行緒會卡在 put
            if not broken:
                try:
                    enc.stdin.write(fr)
                except OSError:
                    broken = True
        try:
            enc.stdin.close()
        except OSError:
            pass

    threading.Thread(target=reader, daemon=True).start()
    wt = threading.Thread(target=writer, daemon=True)
    wt.start()
    try:
        with progress(total, desc) as bar:
            while (buf := q_in.get()) is not None:
                if enc.poll() is not None:
                    raise RuntimeError(f"編碼中斷 (exit {enc.returncode})")
                f = np.frombuffer(buf, np.uint8)
                out = np.empty(frame, np.uint8)
                cv2.remap(f[:ysize].reshape(h, w), my1, my2, cv2.INTER_LINEAR,
                          dst=out[:ysize].reshape(h, w), borderValue=16)                    # Y 黑 = 16
                cv2.remap(f[ysize:].reshape(h // 2, w // 2, 2), mc1, mc2, cv2.INTER_LINEAR,
                          dst=out[ysize:].reshape(h // 2, w // 2, 2), borderValue=(128, 128))  # UV 中性
                q_out.put(out)
                bar.update()
        q_out.put(None)
        wt.join()
        if dec.wait() or enc.wait():
            raise RuntimeError(f"ffmpeg 失敗 (解碼 exit {dec.returncode}, 編碼 exit {enc.returncode})")
    finally:
        for p in (dec, enc):
            if p.poll() is None:
                p.kill()
                p.wait()


# ---------- 主流程 ----------

def convert(match_dir, cam, src, dst, cameras_dir, limit, encoder):
    """轉一支影片。先寫到 .part.mp4，幀數檢查通過才改成正式檔名。"""
    w, h, fps, total = probe(src)
    if limit:
        total = min(total, limit)
    lens, out_intr = load_camera(cameras_dir, cam)
    desc = f"{match_dir.name} Cam {cam}"
    if lens is not None:
        if w % 2 or h % 2:
            raise RuntimeError(f"影片是 {w}x{h}，NV12 編碼需要偶數寬高")
        if (w, h) != CALIB_SIZE:
            lens = scale_intrinsic(lens, CALIB_SIZE, (w, h))
            out_intr = scale_intrinsic(out_intr, CALIB_SIZE, (w, h))
            print(f"{desc}: 自動調整內參 {CALIB_SIZE[0]}x{CALIB_SIZE[1]} -> {w}x{h} "
                  f"(比例 {w / CALIB_SIZE[0]:.6f})", flush=True)
        print(f"{desc}: 拉直魚眼畫面，保留 {w}x{h}", flush=True)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + ".part.mp4")
    try:
        if lens is not None:
            run_undistort(src, tmp, w, h, fps, total, limit, encoder, desc, lens, out_intr)
        else:
            run_plain(src, tmp, fps, total, limit, encoder, desc)
        got = probe(tmp)[3]
        if got != total:
            raise RuntimeError(f"幀數不符: 原片 {total}，轉出 {got}")
        tmp.replace(dst)
    finally:
        tmp.unlink(missing_ok=True)
    print(f"{desc}: 完成，{total} 幀 -> {dst}", flush=True)


def main():
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("match", type=Path, help="場次資料夾 (裡面有 0.mp4 ~ 9.mp4)")
    ap.add_argument("cams", nargs="*", type=int, help="鏡頭編號，不寫就是全部")
    ap.add_argument("--cameras", type=Path, default=DEFAULT_CAMERAS, help="相機參數資料夾")
    ap.add_argument("--encoder", choices=("qsv", "x264"), default="qsv")
    ap.add_argument("--force", action="store_true", help="已存在的也重轉")
    ap.add_argument("--limit", type=int, help="只轉前 N 幀 (測試用，必須搭配 --out)")
    ap.add_argument("--out", type=Path, help=f"輸出資料夾 (預設 <場次>\\{OUT_NAME})")
    a = ap.parse_intermixed_args()

    if a.limit is not None and (a.limit <= 0 or not a.out):
        ap.error("--limit 要大於 0 且必須搭配 --out，避免不完整的影片被當成已轉完")
    d = a.match.resolve()
    vids = source_videos(d) if d.is_dir() else {}
    if not vids:
        ap.error(f"{d} 不存在或裡面沒有 0.mp4 這類影片")

    failed = []
    for cam in a.cams or vids:
        name = f"{d.name} Cam {cam}"
        if cam not in vids:
            print(f"{name}: 失敗，找不到 {d / f'{cam}.mp4'}", flush=True)
            failed.append(name)
            continue
        dst = (a.out or d / OUT_NAME).resolve() / f"{cam}.mp4"
        if dst == vids[cam]:
            ap.error("--out 不能是原始影片所在的資料夾")
        if dst.exists() and not a.force:
            print(f"{name}: 已轉過，跳過", flush=True)
            continue
        try:
            convert(d, cam, vids[cam], dst, a.cameras, a.limit, a.encoder)
        except RuntimeError as e:
            print(f"{name}: 失敗，{e}", flush=True)
            failed.append(name)
    if failed:
        print("\n失敗的鏡頭: " + "、".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已中斷，重跑同一行指令會接著轉剩下的鏡頭。")


