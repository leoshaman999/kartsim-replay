"""
Standalone repo wrapper around PyInstaller build.
Resolves KartSim from `--kartsim-dir`, env `KARTSIM_DIR`, `./KartSim`, or `../KartSim`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

APP_NAME = "KartSimReplayStudio"
APP_VERSION = "1.0.0"

APP_DIR = Path(__file__).resolve().parent
REPO_ROOT = APP_DIR.parent
STUDIO_DIR = REPO_ROOT / "studio"
DIST_KARTSIM = REPO_ROOT / "dist-kartsim"
RELEASE_ROOT = REPO_ROOT / "dist-release"
BUILD_WORK = REPO_ROOT / "build"


def find_kartsim_dir(cli_dir: str | None) -> Path:
    candidates = [
        cli_dir,
        os.environ.get("KARTSIM_DIR"),
        str(REPO_ROOT / "KartSim"),
        str(REPO_ROOT.parent / "KartSim"),
    ]
    for raw in candidates:
        if not raw:
            continue
        p = Path(raw).resolve()
        if (p / "mirror").is_dir() and (p / "client").is_dir():
            return p
    raise SystemExit("KartSim directory not found. Clone KartSim into ./KartSim or pass --kartsim-dir.")


def build_preunlocked_api(api_src: Path, dst_api: Path) -> None:
    dst_api.mkdir(parents=True, exist_ok=True)
    skip_heavy = {"api_shop_catalog.json", "api_lottery_items.json"}
    if api_src.is_dir():
        for p in api_src.iterdir():
            if p.is_file() and p.suffix.lower() == ".json" and p.name not in skip_heavy:
                shutil.copy2(p, dst_api / p.name)
    inv_path = api_src / "api_inventory.json"
    cat_path = api_src / "api_shop_catalog.json"
    payload = json.loads(inv_path.read_text(encoding="utf-8")) if inv_path.is_file() else {"items": []}
    items = payload.setdefault("items", [])
    owned = {(i.get("category"), i.get("itemId")) for i in items if i.get("quantity", 0) > 0 and i.get("expiresAt") is None}
    if cat_path.is_file():
        for entry in json.loads(cat_path.read_text(encoding="utf-8")).get("items", []):
            cat, iid = entry.get("category"), entry.get("itemId")
            if cat in (1, 2, 3, 70) and isinstance(iid, int) and (cat, iid) not in owned:
                items.append({"category": cat, "itemId": iid, "quantity": 1, "expiresAt": None, "source": "offline-unlock"})
                owned.add((cat, iid))
    (dst_api / "api_inventory.json").write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def prepare_bundle(kartsim_dir: Path, bundle_dir: Path) -> None:
    if bundle_dir.exists():
        shutil.rmtree(bundle_dir)
    bundle_dir.mkdir(parents=True, exist_ok=True)
    shutil.copytree(DIST_KARTSIM, bundle_dir / "dist-kartsim")
    dst_mirror = bundle_dir / "mirror"
    dst_mirror.mkdir(parents=True, exist_ok=True)
    for item in (kartsim_dir / "mirror").iterdir():
        if item.name in ("p3553", "index.html"):
            continue
        target = dst_mirror / item.name
        if item.is_dir():
            shutil.copytree(item, target)
        elif item.is_file():
            shutil.copy2(item, target)
    build_preunlocked_api(kartsim_dir / "kart-train" / "webclone" / "api", bundle_dir / "api")


def zip_directory(src_dir: Path, zip_path: Path) -> None:
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for p in sorted(src_dir.rglob("*")):
            if p.is_file():
                zf.write(p, f"{src_dir.name}/{p.relative_to(src_dir).as_posix()}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kartsim-dir", default=None)
    args = ap.parse_args()
    kartsim_dir = find_kartsim_dir(args.kartsim_dir)
    t0 = time.monotonic()

    env = {**os.environ, "KARTSIM_DIR": str(kartsim_dir)}
    res = subprocess.run(["node", str(STUDIO_DIR / "build-replay.mjs")], env=env, check=False)
    if res.returncode != 0:
        raise SystemExit(res.returncode)

    RELEASE_ROOT.mkdir(parents=True, exist_ok=True)
    BUILD_WORK.mkdir(parents=True, exist_ok=True)
    staged_bundle = BUILD_WORK / "bundle"
    prepare_bundle(kartsim_dir, staged_bundle)

    out_dist = RELEASE_ROOT / "pyinstaller-dist"
    if out_dist.exists():
        shutil.rmtree(out_dist)

    sep = ";" if os.name == "nt" else ":"
    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--onedir", "--noconsole",
        "--name", APP_NAME,
        "--distpath", str(out_dist),
        "--workpath", str(BUILD_WORK / "pyi-work"),
        "--specpath", str(BUILD_WORK),
        "--add-data", f"{staged_bundle}{sep}bundle",
        str(APP_DIR / "standalone_app.py"),
    ]
    res = subprocess.run(cmd, check=False)
    if res.returncode != 0:
        raise SystemExit(res.returncode)

    final_dir = RELEASE_ROOT / APP_NAME
    if final_dir.exists():
        shutil.rmtree(final_dir)
    shutil.move(str(out_dist / APP_NAME), str(final_dir))
    shutil.rmtree(out_dist, ignore_errors=True)

    (final_dir / "p3553").mkdir(exist_ok=True)
    (final_dir / "p3553-cache").mkdir(exist_ok=True)
    (final_dir / "fingerings").mkdir(exist_ok=True)
    sample = REPO_ROOT / "samples" / "village_R01_1587_sample.fingering.json"
    if sample.is_file():
        shutil.copy2(sample, final_dir / "fingerings" / sample.name)
    (final_dir / "settings.json").write_text(json.dumps({
        "port": 8795, "host": "127.0.0.1", "driver_name": "KartAI",
        "kartsim_p3553_dir": "", "offline_only": False,
        "upstream_origin": "https://kartweb.app", "window_width": 1280, "window_height": 840,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    zip_path = RELEASE_ROOT / f"{APP_NAME}-win64-v{APP_VERSION}.zip"
    zip_directory(final_dir, zip_path)
    h = hashlib.sha256()
    with open(zip_path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    print(json.dumps({
        "ok": True, "zipPath": str(zip_path),
        "zipSizeMB": round(zip_path.stat().st_size / (1024 * 1024), 2),
        "sha256": h.hexdigest(), "elapsedSec": round(time.monotonic() - t0, 1),
    }, indent=2))


if __name__ == "__main__":
    main()
