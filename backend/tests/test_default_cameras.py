"""沒上傳相機參數時改用預設相機參數。"""

import shutil
import tempfile
import unittest
from pathlib import Path

from app.dataset_cameras import default_camera_files, inspect_cameras, load_cameras
from app.dataset_originals import safe_path
from app.dataset_upload import default_manifest, materialize_default_cameras


class DefaultCamerasTest(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="default-cameras-"))
        self.manifest = default_manifest("0" * 32)

    def tearDown(self):
        shutil.rmtree(self.base, ignore_errors=True)

    def test_bundled_defaults_cover_cam_0_to_9(self):
        names = {path.name for path in default_camera_files()}
        for index in range(10):
            self.assertIn(f"Cam_{index}_intrinsic.npy", names)
            self.assertIn(f"Cam_{index}_extrinsic.npy", names)

    def test_inspection_uses_defaults_when_nothing_uploaded(self):
        result = inspect_cameras(self.base, self.manifest)
        self.assertTrue(result["using_default"])
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["camera_count"], 10)
        self.assertEqual(result["file_count"], 0)
        self.assertTrue(any("預設相機參數" in text for text in result["warnings"]))

    def test_load_cameras_reads_defaults(self):
        cameras = load_cameras(self.base, self.manifest, {}, 50.0)
        self.assertEqual([camera["index"] for camera in cameras], list(range(10)))
        self.assertEqual(len(cameras[0]["projection"]["extrinsic"]), 3)

    def test_materialize_copies_defaults_into_session(self):
        self.assertTrue(materialize_default_cameras(self.base, self.manifest))
        records = self.manifest["categories"]["cameras"]
        self.assertEqual(len(records), 20)
        for record in records:
            self.assertTrue((self.base / record["stored_path"]).is_file())
            self.assertEqual(safe_path(record["relative_path"]), record["relative_path"])
        # 之後就照一般上傳的資料處理，不再當成預設值。
        self.assertFalse(inspect_cameras(self.base, self.manifest)["using_default"])
        self.assertFalse(materialize_default_cameras(self.base, self.manifest))

    def test_uploaded_cameras_replace_defaults(self):
        source = default_camera_files()
        target = self.base / "files" / "cameras"
        target.mkdir(parents=True)
        for order, name in enumerate(("Cam_0_intrinsic.npy", "Cam_0_extrinsic.npy")):
            shutil.copyfile(next(p for p in source if p.name == name), target / name)
            self.manifest["categories"]["cameras"].append({
                "order": order, "original_name": name, "relative_path": f"cameras/{name}",
                "stored_path": f"files/cameras/{name}", "size": 1,
            })
        result = inspect_cameras(self.base, self.manifest)
        self.assertFalse(result["using_default"])
        self.assertEqual(result["camera_count"], 1)
        self.assertFalse(materialize_default_cameras(self.base, self.manifest))


if __name__ == "__main__":
    unittest.main()
