from pathlib import Path

import pytest

from app.reconstruction_assets import _smpl_forward_model

PUBLIC_DIR = Path(__file__).resolve().parents[2] / "frontend" / "public"


@pytest.fixture(autouse=True)
def _clear_url_overrides(monkeypatch):
    for gender in ("", "_MALE", "_FEMALE", "_NEUTRAL"):
        for kind in ("SHARED", "PLAYER"):
            monkeypatch.delenv(f"SMPL_FORWARD{gender}_{kind}_URL", raising=False)


@pytest.mark.parametrize(
    ("gender", "source"),
    [
        ("male", "SMPL_MALE.pkl"),
        ("female", "SMPL_FEMALE.pkl"),
        ("neutral", "SMPL_NEUTRAL.pkl"),
        ("unknown", "SMPL_NEUTRAL.pkl"),
    ],
)
def test_each_gender_points_at_its_own_exported_model(gender, source):
    import json

    config = _smpl_forward_model(gender)
    shared_path = PUBLIC_DIR / config["shared_url"].lstrip("/")
    player_path = PUBLIC_DIR / config["player_url"].lstrip("/")

    assert shared_path.is_file(), shared_path
    assert player_path.is_file(), player_path
    assert json.loads(shared_path.read_text(encoding="utf-8"))["meta"]["source"] == source
    for descriptor in json.loads(shared_path.read_text(encoding="utf-8"))["arrays"].values():
        assert (shared_path.parent / descriptor["url"]).is_file()
