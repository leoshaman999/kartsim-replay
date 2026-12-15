"""
KartSim Headless Replay Studio — Standalone Offline Desktop Application.

Runs as a compiled Windows .exe (via PyInstaller) or directly via Python 3.10+.
Features:
  - Embedded local HTTP/1.1 server (COOP/COEP/CORP + HTTP 206 Range) serving the
    modified Headless KartSim Replay Studio (`dist-kartsim/`) + static assets + offline API mocks
  - Multi-source KartSim `p3553` resource pack resolver (zero-duplication reference to an existing
    local KartSim repo, adjacent `p3553/` folder, `settings.json`, `KARTSIM_DIR`, `--kartsim-dir`)
  - Transparent on-demand Range caching to `./p3553-cache/` so any played track/kart/character
    stays 100% offline forever after first play (or strict `--offline` mode with zero network access)
  - Dedicated desktop app window via Edge/Chrome `--app` mode (falls back to default browser)
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import posixpath
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

APP_VERSION = "1.0.0"
UPSTREAM_DEFAULT = "https://kartweb.app"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
OFFLINE_TOKEN = "offline_" + "0" * 35  # 43 chars matching /^[A-Za-z0-9_-]{43}$/

DEFAULT_SETTINGS: dict[str, Any] = {
    "port": 8795,
    "host": "127.0.0.1",
    "driver_name": "KartAI",
    "kartsim_p3553_dir": "",
    "offline_only": False,
    "upstream_origin": UPSTREAM_DEFAULT,
    "window_width": 1280,
    "window_height": 840,
}


def get_app_home() -> Path:
    """Writable directory next to the executable (or current package directory in dev mode)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def get_bundle_root() -> Path:
    """Read-only bundled assets root (PyInstaller _MEIPASS/bundle or local workspace fallback)."""
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        cand = Path(meipass) / "bundle"
        if cand.is_dir():
            return cand
    home = get_app_home()
    for cand in (home / "bundle", home / "_internal" / "bundle"):
        if cand.is_dir():
            return cand
    # Dev mode inside kart-ai-lab/packaging/
    return home.parent


def load_or_create_settings(app_home: Path) -> dict[str, Any]:
    settings_path = app_home / "settings.json"
    cfg = dict(DEFAULT_SETTINGS)
    if settings_path.is_file():
        try:
            loaded = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
        except Exception as exc:
            print(f"[studio] WARN invalid settings.json ({exc}), using defaults.", flush=True)
    else:
        try:
            settings_path.write_text(
                json.dumps(cfg, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
        except OSError:
            pass
    return cfg


def normalize_p3553_dir(raw: str | Path | None) -> Path | None:
    """Accepts KartSim root, KartSim/mirror, or KartSim/mirror/p3553 directly."""
    if not raw:
        return None
    p = Path(str(raw).strip().strip('"')).expanduser()
    if not p.exists():
        return None
    for cand in (p, p / "p3553", p / "mirror" / "p3553"):
        if cand.is_dir() and any(cand.iterdir()):
            return cand.resolve()
    if p.is_dir():
        return p.resolve()
    return None


def discover_p3553_dirs(app_home: Path, cli_kartsim_dir: str | None, settings: dict[str, Any]) -> list[Path]:
    """Ordered list of local KartSim p3553 pack folders to check before cache/network."""
    candidates: list[str | Path | None] = [
        cli_kartsim_dir,
        os.environ.get("KARTSIM_DIR"),
        os.environ.get("KARTSIM_P3553_DIR"),
        settings.get("kartsim_p3553_dir"),
        app_home / "p3553",
        app_home / "KartSim" / "mirror" / "p3553",
        app_home.parent / "KartSim" / "mirror" / "p3553",
        app_home.parent.parent / "KartSim" / "mirror" / "p3553",
    ]
    dirs: list[Path] = []
    seen: set[str] = set()
    for raw in candidates:
        resolved = normalize_p3553_dir(raw)
        if resolved is not None:
            key = str(resolved).lower()
            if key not in seen:
                seen.add(key)
                dirs.append(resolved)
    return dirs


class StudioRuntime:
    def __init__(
        self,
        app_home: Path,
        bundle_root: Path,
        settings: dict[str, Any],
        p3553_dirs: list[Path],
        offline_only: bool,
    ) -> None:
        self.app_home = app_home
        self.bundle_root = bundle_root
        self.settings = settings
        self.p3553_dirs = p3553_dirs
        self.offline_only = offline_only
        self.upstream_origin = str(settings.get("upstream_origin") or UPSTREAM_DEFAULT).rstrip("/")
        self.driver_name = str(settings.get("driver_name") or "KartAI")

        # Locate static roots (works both frozen in PyInstaller bundle and in dev workspace)
        if (bundle_root / "dist-kartsim").is_dir():
            self.dist_dir = bundle_root / "dist-kartsim"
            self.mirror_dir = bundle_root / "mirror" if (bundle_root / "mirror").is_dir() else (bundle_root.parent / "KartSim" / "mirror")
            self.api_dir = bundle_root / "api" if (bundle_root / "api").is_dir() else (bundle_root.parent / "KartSim" / "kart-train" / "webclone" / "api")
        else:
            self.dist_dir = bundle_root
            self.mirror_dir = bundle_root / "mirror"
            self.api_dir = bundle_root / "api"

        self.cache_dir = app_home / "p3553-cache"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.fingerings_dir = app_home / "fingerings"
        self.fingerings_dir.mkdir(parents=True, exist_ok=True)

        self.manifest: dict[str, int] = self._load_manifest()
        self.unlocked_inventory: bytes = self._build_unlocked_inventory()
        self._meta_cache: dict[tuple[str, int, int], dict[str, Any]] = {}
        self._lock = threading.Lock()
        self._range_locks: dict[str, threading.Lock] = {}

    def _get_range_lock(self, key: str) -> threading.Lock:
        with self._lock:
            lk = self._range_locks.get(key)
            if lk is None:
                lk = threading.Lock()
                self._range_locks[key] = lk
            return lk

    def _load_manifest(self) -> dict[str, int]:
        out: dict[str, int] = {}
        manifest_path = self.mirror_dir / "__p3553" / "resources"
        if manifest_path.is_file():
            try:
                data = json.loads(manifest_path.read_text(encoding="utf-8"))
                for row in data.get("files", []):
                    name = row.get("name")
                    size = row.get("size")
                    if isinstance(name, str) and isinstance(size, int):
                        out[name] = size
            except Exception as exc:
                print(f"[studio] WARN failed reading manifest: {exc}", flush=True)
        return out

    def _build_unlocked_inventory(self) -> bytes:
        inv_path = self.api_dir / "api_inventory.json"
        if inv_path.is_file():
            payload = json.loads(inv_path.read_text(encoding="utf-8"))
        else:
            payload = {"items": [], "serverTime": int(time.time() * 1000)}

        cat_path = self.api_dir / "api_shop_catalog.json"
        if cat_path.is_file():
            items = payload.setdefault("items", [])
            owned = {
                (item.get("category"), item.get("itemId"))
                for item in items
                if item.get("quantity", 0) > 0 and item.get("expiresAt") is None
            }
            try:
                catalog = json.loads(cat_path.read_text(encoding="utf-8")).get("items", [])
                for entry in catalog:
                    cat = entry.get("category")
                    iid = entry.get("itemId")
                    if cat in (1, 2, 3, 70) and isinstance(iid, int) and (cat, iid) not in owned:
                        items.append({
                            "category": cat,
                            "itemId": iid,
                            "quantity": 1,
                            "expiresAt": None,
                            "source": "offline-unlock",
                        })
                        owned.add((cat, iid))
            except Exception:
                pass
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def build_mock_api_bytes(self, api_path: str) -> bytes:
        if api_path == "/multiplayer/auth/config":
            return json.dumps({
                "backendOrigin": None,
                "loginRequired": False,
                "registration": "open",
                "guests": False,
            }).encode("utf-8")
        if api_path == "/api/inventory":
            return self.unlocked_inventory

        base = api_path.strip("/").replace("/", "_")
        cand = self.api_dir / f"{base}.json"
        if cand.is_file():
            raw = cand.read_bytes()
            try:
                payload = json.loads(raw)
                acct_path = self.api_dir / "api_account.json"
                orig_nick = None
                if acct_path.is_file():
                    orig_nick = json.loads(acct_path.read_text(encoding="utf-8")).get("account", {}).get("nickname")

                def _visit(val: Any) -> None:
                    if isinstance(val, dict):
                        for k, v in val.items():
                            if k in ("nickname", "displayName") and orig_nick and v == orig_nick:
                                val[k] = self.driver_name
                            else:
                                _visit(v)
                    elif isinstance(val, list):
                        for child in val:
                            _visit(child)

                _visit(payload)
                return json.dumps(payload, ensure_ascii=False).encode("utf-8")
            except Exception:
                return raw
        return b"{}"

    def find_local_pack(self, safe_name: str, expected_size: int | None) -> Path | None:
        for folder in self.p3553_dirs:
            cand = folder / safe_name
            if not cand.is_file():
                continue
            local_size = cand.stat().st_size
            # Guard against unpulled ~130B Git LFS pointer files
            if (expected_size is not None and local_size == expected_size) or (expected_size is None and local_size > 1024):
                return cand
        return None

    def _open_upstream(self, req: urllib.request.Request, timeout: float = 45.0):
        try:
            return urllib.request.urlopen(req, timeout=timeout)
        except Exception as first_err:
            try:
                direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                return direct.open(req, timeout=timeout)
            except Exception:
                raise first_err

    def fetch_or_cache_range(self, name: str, start: int, end: int, total_size: int) -> bytes:
        safe_dir = self.cache_dir / name
        safe_dir.mkdir(parents=True, exist_ok=True)
        chunk_path = safe_dir / f"{start}_{end}.bin"
        if chunk_path.is_file() and chunk_path.stat().st_size == (end - start + 1):
            return chunk_path.read_bytes()

        if self.offline_only:
            raise FileNotFoundError(
                f"Offline mode enabled and pack '{name}' (bytes {start}-{end}) is not in local p3553/ or p3553-cache/."
            )

        lk = self._get_range_lock(f"{name}:{start}-{end}")
        with lk:
            if chunk_path.is_file() and chunk_path.stat().st_size == (end - start + 1):
                return chunk_path.read_bytes()
            url = f"{self.upstream_origin}/p3553/{urllib.parse.quote(name)}"
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Referer": self.upstream_origin + "/",
                    "Origin": self.upstream_origin,
                    "Range": f"bytes={start}-{end}",
                },
                method="GET",
            )
            with self._open_upstream(req, timeout=60.0) as resp:
                data = resp.read()
            expected_len = end - start + 1
            if len(data) == total_size and start == 0 and expected_len < total_size:
                data = data[start : end + 1]
            tmp = chunk_path.with_suffix(".bin.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, chunk_path)
            return data

    def fetch_or_cache_full(self, name: str, expected_size: int | None) -> bytes:
        safe_dir = self.cache_dir / name
        safe_dir.mkdir(parents=True, exist_ok=True)
        full_path = safe_dir / "full.bin"
        if full_path.is_file() and (expected_size is None or full_path.stat().st_size == expected_size):
            return full_path.read_bytes()

        if self.offline_only:
            raise FileNotFoundError(
                f"Offline mode enabled and pack '{name}' is not in local p3553/ or p3553-cache/."
            )

        lk = self._get_range_lock(f"{name}:full")
        with lk:
            if full_path.is_file() and (expected_size is None or full_path.stat().st_size == expected_size):
                return full_path.read_bytes()
            url = f"{self.upstream_origin}/p3553/{urllib.parse.quote(name)}"
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Referer": self.upstream_origin + "/",
                    "Origin": self.upstream_origin,
                },
                method="GET",
            )
            with self._open_upstream(req, timeout=120.0) as resp:
                data = resp.read()
            tmp = full_path.with_suffix(".bin.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, full_path)
            return data

    def _fingering_sources(self) -> list[tuple[str, Path]]:
        sources: list[tuple[str, Path]] = [("sample", self.fingerings_dir)]
        # Also auto-discover kart-ai-lab exports if running adjacent to a training folder
        for base in (self.app_home, self.app_home.parent):
            exp = base / "exports"
            if exp.is_dir():
                sources.insert(0, ("best", exp))
                if (exp / "recent").is_dir():
                    sources.insert(1, ("recent", exp / "recent"))
                break
        return sources

    def _read_fingering_meta(self, path: Path) -> dict[str, Any]:
        st = path.stat()
        key = (str(path), st.st_mtime_ns, st.st_size)
        with self._lock:
            cached = self._meta_cache.get(key)
            if cached is not None:
                return cached
        meta: dict[str, Any] = {}
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            race = doc.get("race") or {}
            timing = doc.get("timing") or {}
            summary = doc.get("summary") or {}
            meta = {
                "trackId": race.get("trackId"),
                "kartId": (race.get("kart") or {}).get("itemId"),
                "tickMs": timing.get("tickMs"),
                "raceMs": summary.get("raceMs"),
                "stage": summary.get("stage"),
            }
        except Exception:
            pass
        with self._lock:
            if len(self._meta_cache) > 256:
                self._meta_cache.clear()
            self._meta_cache[key] = meta
        return meta

    def list_local_fingerings(self) -> dict[str, Any]:
        items: list[dict[str, Any]] = []
        for group, folder in self._fingering_sources():
            if not folder.is_dir():
                continue
            rows = []
            for p in folder.iterdir():
                if not p.is_file() or not p.name.lower().endswith(".json"):
                    continue
                if p.name.lower() == "settings.json":
                    continue
                st = p.stat()
                meta = self._read_fingering_meta(p)
                rows.append({
                    "id": f"{group}/{p.name}",
                    "group": group,
                    "name": p.name,
                    "sizeKb": round(st.st_size / 1024.0, 1),
                    "mtime": st.st_mtime,
                    "mtimeStr": time.strftime("%m-%d %H:%M", time.localtime(st.st_mtime)),
                    **{k: v for k, v in meta.items() if v is not None},
                })
            rows.sort(key=lambda x: x["mtime"], reverse=True)
            for row in rows:
                row.pop("mtime", None)
            items.extend(rows)
        return {"maxRecent": 20, "items": items}

    def resolve_fingering_path(self, rel: str) -> Path | None:
        parts = rel.strip("/").split("/")
        if len(parts) != 2:
            return None
        group, name = parts
        safe_name = os.path.basename(name)
        if safe_name != name or not safe_name.lower().endswith(".json"):
            return None
        folder_map = dict(self._fingering_sources())
        folder = folder_map.get(group)
        if folder is None:
            return None
        target = folder / safe_name
        return target if target.is_file() else None


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address) -> None:
        _, exc, _ = sys.exc_info()
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def make_handler(runtime: StudioRuntime, verbose: bool = False):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = f"KartSimReplayStudio/{APP_VERSION}"

        def log_message(self, fmt: str, *args) -> None:
            if verbose:
                print("  [http] " + (fmt % args), flush=True)

        def _common_headers(self, ctype: str, length: int, extra: dict[str, str] | None = None) -> None:
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(length))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
            for k, v in (extra or {}).items():
                self.send_header(k, v)

        def _send(self, status: int, body: bytes, ctype: str = "application/octet-stream", extra: dict[str, str] | None = None) -> None:
            self.send_response(status)
            self._common_headers(ctype, len(body), extra)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _json(self, status: int, obj: Any) -> None:
            self._send(
                status,
                json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                "application/json; charset=utf-8",
                {"Cache-Control": "no-store"},
            )

        def _serve_file(self, full: Path) -> None:
            ctype = mimetypes.guess_type(str(full))[0] or "application/octet-stream"
            low = full.name.lower()
            if low.endswith(".js") or low.endswith(".mjs"):
                ctype = "text/javascript; charset=utf-8"
            elif low.endswith(".wasm"):
                ctype = "application/wasm"
            elif low.endswith(".html"):
                ctype = "text/html; charset=utf-8"
            elif low.endswith(".css"):
                ctype = "text/css; charset=utf-8"

            size = full.stat().st_size
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                start_s, _, end_s = rng[6:].partition("-")
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else size - 1
                end = min(end, size - 1)
                if start > end or start < 0:
                    self.send_response(416)
                    self._common_headers("text/plain", 0, {"Content-Range": f"bytes */{size}"})
                    self.end_headers()
                    return
                if self.command == "HEAD":
                    self.send_response(206)
                    self._common_headers(
                        ctype,
                        end - start + 1,
                        {"Content-Range": f"bytes {start}-{end}/{size}", "Accept-Ranges": "bytes"},
                    )
                    self.end_headers()
                    return
                with open(full, "rb") as fh:
                    fh.seek(start)
                    data = fh.read(end - start + 1)
                self.send_response(206)
                self._common_headers(
                    ctype,
                    len(data),
                    {"Content-Range": f"bytes {start}-{end}/{size}", "Accept-Ranges": "bytes"},
                )
                self.end_headers()
                self.wfile.write(data)
                return

            if self.command == "HEAD":
                self.send_response(200)
                self._common_headers(ctype, size, {"Accept-Ranges": "bytes"})
                self.end_headers()
                return

            extra = {"Accept-Ranges": "bytes"}
            if low.endswith(".html"):
                extra["Cache-Control"] = "no-store"
            self._send(200, full.read_bytes(), ctype, extra)

        def _serve_p3553(self, pack_name: str) -> None:
            safe_name = os.path.basename(pack_name)
            if safe_name != pack_name or not safe_name:
                return self._json(403, {"error": "forbidden"})

            expected_size = runtime.manifest.get(safe_name)
            local_pack = runtime.find_local_pack(safe_name, expected_size)
            if local_pack is not None:
                return self._serve_file(local_pack)

            rng = self.headers.get("Range")
            if self.command == "HEAD" and expected_size is not None and not rng:
                self.send_response(200)
                self._common_headers("application/octet-stream", expected_size, {"Accept-Ranges": "bytes"})
                self.end_headers()
                return

            try:
                if rng and rng.startswith("bytes=") and expected_size is not None:
                    start_s, _, end_s = rng[6:].partition("-")
                    start = int(start_s) if start_s else 0
                    end = int(end_s) if end_s else expected_size - 1
                    end = min(end, expected_size - 1)
                    if start > end or start < 0:
                        self.send_response(416)
                        self._common_headers("text/plain", 0, {"Content-Range": f"bytes */{expected_size}"})
                        self.end_headers()
                        return
                    if self.command == "HEAD":
                        self.send_response(206)
                        self._common_headers(
                            "application/octet-stream",
                            end - start + 1,
                            {"Content-Range": f"bytes {start}-{end}/{expected_size}", "Accept-Ranges": "bytes"},
                        )
                        self.end_headers()
                        return
                    data = runtime.fetch_or_cache_range(safe_name, start, end, expected_size)
                    self.send_response(206)
                    self._common_headers(
                        "application/octet-stream",
                        len(data),
                        {"Content-Range": f"bytes {start}-{end}/{expected_size}", "Accept-Ranges": "bytes"},
                    )
                    self.end_headers()
                    self.wfile.write(data)
                    return

                data = runtime.fetch_or_cache_full(safe_name, expected_size)
                self._send(200, data, "application/octet-stream", {"Accept-Ranges": "bytes"})
            except FileNotFoundError as exc:
                self._json(503, {"error": "OFFLINE_PACK_MISSING", "file": safe_name, "detail": str(exc)})
            except Exception as exc:
                print(f"[studio] ERROR fetching /p3553/{safe_name}: {exc}", flush=True)
                self._json(502, {"error": "P3553_PROXY_FAILED", "file": safe_name, "detail": str(exc)[:240]})

        def do_GET(self) -> None:
            raw_path = self.path.split("?", 1)[0]
            path = urllib.parse.unquote(raw_path)

            if path == "/api/studio-health":
                return self._json(200, {
                    "ok": True,
                    "version": APP_VERSION,
                    "offlineOnly": runtime.offline_only,
                    "p3553Dirs": [str(d) for d in runtime.p3553_dirs],
                    "cacheDir": str(runtime.cache_dir),
                    "manifestPacks": len(runtime.manifest),
                })

            if path == "/api/local-fingerings":
                return self._json(200, runtime.list_local_fingerings())

            if path.startswith("/api/local-fingerings/"):
                rel = path[len("/api/local-fingerings/") :]
                target = runtime.resolve_fingering_path(rel)
                if target is None:
                    return self._json(404, {"error": "FINGERING_NOT_FOUND"})
                return self._send(200, target.read_bytes(), "application/json; charset=utf-8", {"Cache-Control": "no-store"})

            if path.startswith("/__p3553/"):
                name = os.path.basename(path.rstrip("/"))
                cand = runtime.mirror_dir / "__p3553" / name
                if cand.is_file():
                    return self._send(200, cand.read_bytes(), "application/octet-stream")
                return self._json(404, {"error": "NO_SUCH_INDEX", "path": path})

            if path.startswith("/p3553/"):
                return self._serve_p3553(path[len("/p3553/") :])

            if path.startswith(("/api/", "/multiplayer/")):
                body = runtime.build_mock_api_bytes(path)
                return self._send(200, body, "application/json; charset=utf-8", {"Cache-Control": "no-store"})

            if path == "/":
                path = "/index.html"
            rel = posixpath.normpath(path).lstrip("/")
            if rel.startswith(".."):
                return self._json(403, {"error": "forbidden"})

            for base_dir in (runtime.dist_dir, runtime.mirror_dir):
                cand = base_dir / Path(*rel.split("/"))
                if cand.is_dir():
                    cand = cand / "index.html"
                if cand.is_file():
                    return self._serve_file(cand)

            if not os.path.splitext(rel)[1]:
                idx = runtime.dist_dir / "index.html"
                if idx.is_file():
                    return self._serve_file(idx)

            self._send(404, b"not found", "text/plain; charset=utf-8")

        def do_HEAD(self) -> None:
            self.do_GET()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            path = self.path.split("?", 1)[0]
            if path.endswith("/multiplayer/auth/login") or path.endswith("/multiplayer/auth/register"):
                try:
                    payload = json.loads(body or b"{}")
                except Exception:
                    payload = {}
                username = str(payload.get("username") or "offline")
                return self._json(200, {
                    "account": {"username": username, "nickname": runtime.driver_name, "admin": False},
                    "token": OFFLINE_TOKEN,
                })
            if path.startswith(("/api/", "/multiplayer/")):
                return self._json(200, {})
            self._json(404, {"error": "not found"})

        def do_PUT(self) -> None:
            self.do_POST()

        def do_DELETE(self) -> None:
            self.do_POST()

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS,HEAD")
            self.send_header("Content-Length", "0")
            self.end_headers()

    return Handler


def find_chromium_browser() -> str | None:
    """Locate Edge or Chrome on Windows/macOS/Linux for clean frameless --app desktop mode."""
    if sys.platform.startswith("win"):
        program_files = [
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("LocalAppData", ""),
        ]
        rels = [
            r"Microsoft\Edge\Application\msedge.exe",
            r"Google\Chrome\Application\chrome.exe",
            r"Chromium\Application\chrome.exe",
        ]
        for base in program_files:
            if not base:
                continue
            for rel in rels:
                cand = Path(base) / rel
                if cand.is_file():
                    return str(cand)
        return shutil.which("msedge") or shutil.which("chrome")
    if sys.platform == "darwin":
        for cand in (
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ):
            if os.path.isfile(cand):
                return cand
        return None
    for name in ("microsoft-edge", "google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    return None


def bind_server(host: str, preferred_port: int, handler_cls) -> tuple[QuietThreadingHTTPServer, int]:
    for port in (preferred_port, 0):
        try:
            srv = QuietThreadingHTTPServer((host, port), handler_cls)
            return srv, int(srv.server_address[1])
        except OSError:
            if port == 0:
                raise
    raise RuntimeError("Failed to bind local HTTP server")


def main() -> None:
    app_home = get_app_home()
    bundle_root = get_bundle_root()
    settings = load_or_create_settings(app_home)

    ap = argparse.ArgumentParser(description="KartSim Headless Replay Studio (Standalone Offline App)")
    ap.add_argument("--host", default=str(settings.get("host") or "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(settings.get("port") or 8795))
    ap.add_argument("--kartsim-dir", default=None, help="Path to local KartSim repo or mirror/p3553 directory")
    ap.add_argument("--offline", action="store_true", help="Strict offline mode (never contact kartweb.app)")
    ap.add_argument("--no-browser", action="store_true", help="Run server only without launching a desktop window")
    ap.add_argument("--browser", action="store_true", help="Open in default web browser instead of app window")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    offline_only = bool(args.offline or settings.get("offline_only"))
    p3553_dirs = discover_p3553_dirs(app_home, args.kartsim_dir, settings)
    runtime = StudioRuntime(app_home, bundle_root, settings, p3553_dirs, offline_only)

    handler_cls = make_handler(runtime, verbose=args.verbose)
    server, actual_port = bind_server(args.host, args.port, handler_cls)
    browse_host = "127.0.0.1" if args.host in ("0.0.0.0", "") else args.host
    url = f"http://{browse_host}:{actual_port}/"

    print(f"[KartSimReplayStudio v{APP_VERSION}] Running at {url}", flush=True)
    print(f"[KartSimReplayStudio] Offline-only: {offline_only} | Local p3553 dirs: {[str(d) for d in p3553_dirs]}", flush=True)
    print(f"[KartSimReplayStudio] Cache dir   : {runtime.cache_dir}", flush=True)

    if args.no_browser:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
        return

    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    browser_exe = None if args.browser else find_chromium_browser()
    if browser_exe:
        profile_dir = app_home / ".app-profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        w = int(settings.get("window_width") or 1280)
        h = int(settings.get("window_height") or 840)
        cmd = [
            browser_exe,
            f"--app={url}",
            f"--window-size={w},{h}",
            f"--user-data-dir={profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
        ]
        try:
            proc = subprocess.Popen(cmd)
            proc.wait()
        except KeyboardInterrupt:
            pass
        finally:
            server.shutdown()
            server.server_close()
    else:
        webbrowser.open(url)
        try:
            while True:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
