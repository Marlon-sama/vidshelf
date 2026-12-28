#!/usr/bin/env python3
"""
VidShelf - a small self-hosted web app for browsing, searching, tagging and
playing a folder full of arbitrary video files.

Requirements: Python 3.9+ and ffmpeg/ffprobe. No third-party Python packages.

    python3 vidshelf.py --media /path/to/videos --data ./vidshelf-data

The media folders are only written to when you upload, rename or delete something
through the web page. Everything else VidShelf
creates (database, thumbnails) lives in the --data folder.
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import hmac
import json
import logging
import os
import queue
import re
import secrets
import shlex
import shutil
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

__version__ = "1.12.1"
log = logging.getLogger("vidshelf")

VIDEO_EXTS = {
    ".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".wmv", ".flv", ".mpg",
    ".mpeg", ".m2ts", ".mts", ".ts", ".3gp", ".3g2", ".ogv", ".vob", ".divx",
    ".asf", ".rm", ".rmvb", ".f4v", ".mxf", ".dv",
}
# Containers/codecs browsers can usually play natively. Anything else is
# transcoded on the fly; the UI also falls back to transcoding if direct
# playback fails.
DIRECT_CONTAINERS = {".mp4", ".m4v", ".webm", ".mov", ".mkv", ".ogv"}
DIRECT_VCODECS = {"h264", "vp8", "vp9", "av1", "hevc", "theora"}
DIRECT_ACODECS = {None, "aac", "mp3", "opus", "vorbis", "flac"}
SKIP_DIRS = {"@eaDir", "#recycle", "#snapshot", "$RECYCLE.BIN", "System Volume Information", "lost+found"}
MIME = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
    ".mkv": "video/x-matroska", ".mov": "video/quicktime", ".ogv": "video/ogg",
    ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".flv": "video/x-flv",
    ".mpg": "video/mpeg", ".mpeg": "video/mpeg", ".ts": "video/mp2t", ".3gp": "video/3gpp",
}
STATIC_MIME = {
    ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
}

THUMB_W, THUMB_H = 480, 270
SPRITE_FRAMES, SPRITE_W, SPRITE_H = 10, 256, 144

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")


class Config:
    roots: list = []
    mount_parents: dict = {}
    mounts: list = []
    data: str = ""
    db_path: str = ""
    no_login: bool = False
    managed_login: bool = False   # credentials come from flags/env, not the web UI
    workers: int = 2
    rescan_minutes: float = 30
    sprites: bool = True
    follow_symlinks: bool = False
    ffmpeg: str = "ffmpeg"
    ffprobe: str = "ffprobe"
    preset: str = "veryfast"
    crf: int = 23
    max_dim: int = 1920


CFG = Config()


# --------------------------------------------------------------------------
# Database
# --------------------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS videos(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  root TEXT NOT NULL,
  rel TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime REAL NOT NULL,
  fp TEXT,
  added REAL NOT NULL,
  missing INTEGER NOT NULL DEFAULT 0,
  state INTEGER NOT NULL DEFAULT 0,        -- 0 pending, 1 ok, 2 failed
  thumb_v INTEGER NOT NULL DEFAULT 0,
  has_sprite INTEGER NOT NULL DEFAULT 0,
  duration REAL, width INTEGER, height INTEGER,
  vcodec TEXT, acodec TEXT, pix_fmt TEXT, bitrate INTEGER,
  views INTEGER NOT NULL DEFAULT 0,
  last_viewed REAL
);
CREATE INDEX IF NOT EXISTS idx_videos_fp ON videos(fp);
CREATE INDEX IF NOT EXISTS idx_videos_missing ON videos(missing, state);
CREATE TABLE IF NOT EXISTS tags(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS video_tags(
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(video_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_vt_tag ON video_tags(tag_id);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  expires REAL NOT NULL
);
"""


def connect() -> sqlite3.Connection:
    con = sqlite3.connect(CFG.db_path, timeout=30, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.create_function("file_ext", 1, lambda n: os.path.splitext(n or "")[1][1:].lower(), deterministic=True)
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA synchronous=NORMAL")
    return con


def init_db():
    con = connect()
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    row = con.execute("SELECT value FROM settings WHERE key='hidden_folders'").fetchone()
    if row:
        try:
            set_hidden_cache(json.loads(row[0]))
        except ValueError:
            pass
    # Anything that was mid-processing when we last stopped gets retried.
    con.close()


# Folders the user has switched off (absolute paths). A video is hidden when it
# lives in one of these folders or any of their subfolders.
_HIDDEN: list = []
_HIDDEN_LOCK = threading.Lock()


def set_hidden_cache(paths):
    global _HIDDEN
    with _HIDDEN_LOCK:
        _HIDDEN = sorted({os.path.normpath(p) for p in paths if isinstance(p, str) and p})


def hidden_folders() -> list:
    with _HIDDEN_LOCK:
        return list(_HIDDEN)


def hidden_clause():
    """SQL (and params) that excludes videos inside hidden folders."""
    paths = hidden_folders()
    if not paths:
        return "", []
    # not LIKE: that would ignore case and mix up "Clips" and "clips"
    pre = [p.rstrip(os.sep) + os.sep for p in paths]
    return " AND ".join(["substr(v.path, 1, ?) <> ?"] * len(pre)), [x for p in pre for x in (len(p), p)]


def thumb_path(vid: int) -> str:
    return os.path.join(CFG.data, "thumbs", str(vid // 1000), f"{vid}.jpg")


def sprite_path(vid: int) -> str:
    return os.path.join(CFG.data, "sprites", str(vid // 1000), f"{vid}.jpg")


# --------------------------------------------------------------------------
# Login: one account, scrypt-hashed password, sessions stored server-side
# --------------------------------------------------------------------------

SESSION_COOKIE = "vidshelf_session"
SESSION_DAYS = 30
MIN_PASSWORD = 8
_SCRYPT_LOCK = threading.Lock()   # one hash at a time: 16 MB each, so a flood can't eat the RAM


def _scrypt(password: str, salt: bytes) -> bytes:
    with _SCRYPT_LOCK:
        return hashlib.scrypt(password.encode("utf-8", "surrogatepass"), salt=salt, n=2 ** 14, r=8, p=1)


def get_login(con):
    row = con.execute("SELECT value FROM settings WHERE key='login'").fetchone()
    return json.loads(row[0]) if row else None


def login_record(user: str, password: str) -> str:
    salt = secrets.token_bytes(16)
    return json.dumps({"user": user, "salt": salt.hex(), "hash": _scrypt(password, salt).hex()})


def check_login(login, user: str, password: str) -> bool:
    ok = hmac.compare_digest(_scrypt(password, bytes.fromhex(login["salt"])).hex(), login["hash"])
    same = hmac.compare_digest(user.strip().casefold().encode("utf-8", "surrogatepass"),
                               login["user"].casefold().encode("utf-8", "surrogatepass"))
    return ok and same


def replace_login(con, user: str, password: str):
    """Store new credentials and sign out every device."""
    rec = login_record(user, password)
    with con:
        con.execute("INSERT INTO settings(key, value) VALUES('login', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (rec,))
        con.execute("DELETE FROM sessions")


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8", "surrogatepass")).hexdigest()


def new_session(con) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with con:
        con.execute("DELETE FROM sessions WHERE expires < ?", (now,))
        con.execute("INSERT INTO sessions(token_hash, expires) VALUES(?,?)",
                    (_token_hash(token), now + SESSION_DAYS * 86400))
    return token


def session_valid(con, token) -> bool:
    if not token:
        return False
    return con.execute("SELECT 1 FROM sessions WHERE token_hash=? AND expires > ?",
                       (_token_hash(token), time.time())).fetchone() is not None


class Throttle:
    """Blocks an address after too many wrong passwords."""
    LIMIT, WINDOW = 8, 300

    def __init__(self):
        self.lock = threading.Lock()
        self.fails = {}

    def take(self, ip) -> int:
        """Count an attempt. Returns 0 if allowed, else seconds to wait."""
        now = time.time()
        with self.lock:
            if len(self.fails) > 5000:
                self.fails = {k: v for k, v in self.fails.items() if v[-1] > now - self.WINDOW}
            recent = [t for t in self.fails.get(ip, []) if t > now - self.WINDOW]
            if len(recent) >= self.LIMIT:
                return int(recent[0] + self.WINDOW - now) + 1
            self.fails[ip] = recent + [now]
            return 0

    def clear(self, ip):
        with self.lock:
            self.fails.pop(ip, None)


THROTTLE = Throttle()


# --------------------------------------------------------------------------
# ffmpeg helpers
# --------------------------------------------------------------------------

def run(cmd, timeout):
    try:
        return subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        log.warning("timeout: %s", " ".join(shlex.quote(c) for c in cmd[:8]))
        return None


def probe(path: str):
    r = run([CFG.ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], 90)
    if r is None or r.returncode != 0:
        return None
    try:
        d = json.loads(r.stdout or b"{}")
    except ValueError:
        return None
    streams = d.get("streams") or []
    fmt = d.get("format") or {}
    vs = [s for s in streams if s.get("codec_type") == "video"
          and not (s.get("disposition") or {}).get("attached_pic")]
    aus = [s for s in streams if s.get("codec_type") == "audio"]
    v = vs[0] if vs else {}

    def fnum(x):
        try:
            return float(x)
        except (TypeError, ValueError):
            return None

    duration = fnum(fmt.get("duration")) or fnum(v.get("duration"))
    w, h = v.get("width"), v.get("height")
    rot = 0
    for sd in v.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(fnum(sd["rotation"]) or 0)
    rot = rot or int(fnum((v.get("tags") or {}).get("rotate")) or 0)
    if w and h and abs(rot) % 180 == 90:
        w, h = h, w
    br = fnum(fmt.get("bit_rate"))
    return {
        "duration": duration, "width": w, "height": h,
        "vcodec": v.get("codec_name"), "acodec": aus[0].get("codec_name") if aus else None,
        "pix_fmt": v.get("pix_fmt"), "bitrate": int(br) if br else None,
    }


def _scale_pad(w, h):
    return (f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1")


def grab_frame(path: str, t: float, out: str) -> bool:
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    for ts in ([t, 0.0] if t > 0 else [0.0]):
        cmd = [CFG.ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-y"]
        if ts > 0:
            cmd += ["-ss", f"{ts:.3f}"]
        cmd += ["-i", path, "-map", "0:v:0", "-frames:v", "1", "-vf", _scale_pad(THUMB_W, THUMB_H),
                "-q:v", "3", "-f", "image2", tmp]
        r = run(cmd, 120)
        if r is not None and r.returncode == 0 and os.path.exists(tmp) and os.path.getsize(tmp) > 0:
            os.replace(tmp, out)
            return True
    try:
        os.remove(tmp)
    except OSError:
        pass
    return False


def make_sprite(path: str, duration: float, out: str) -> bool:
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    n = SPRITE_FRAMES
    cmd = [CFG.ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-y"]
    for i in range(n):
        cmd += ["-ss", f"{duration * (i + 0.5) / n:.3f}", "-i", path]
    parts = [f"[{i}:v:0]trim=end_frame=1,{_scale_pad(SPRITE_W, SPRITE_H)}[v{i}]" for i in range(n)]
    parts.append("".join(f"[v{i}]" for i in range(n)) + f"hstack=inputs={n}[out]")
    cmd += ["-filter_complex", ";".join(parts), "-map", "[out]", "-frames:v", "1",
            "-q:v", "5", "-f", "image2", tmp]
    r = run(cmd, 240)
    if r is not None and r.returncode == 0 and os.path.exists(tmp) and os.path.getsize(tmp) > 0:
        os.replace(tmp, out)
        return True
    try:
        os.remove(tmp)
    except OSError:
        pass
    return False


def fingerprint(path: str, size: int):
    """Cheap content fingerprint so tags survive renames/moves."""
    try:
        h = hashlib.sha1(str(size).encode())
        with open(path, "rb") as f:
            h.update(f.read(65536))
            if size > 131072:
                f.seek(size - 65536)
                h.update(f.read(65536))
        return h.hexdigest()
    except OSError:
        return None


def direct_playable(row) -> bool:
    ext = os.path.splitext(row["name"])[1].lower()
    if ext not in DIRECT_CONTAINERS:
        return False
    if row["vcodec"] and row["vcodec"] not in DIRECT_VCODECS:
        return False
    if row["acodec"] not in DIRECT_ACODECS:
        return False
    if row["vcodec"] == "h264" and row["pix_fmt"] not in (None, "yuv420p", "yuvj420p"):
        return False
    return True


# --------------------------------------------------------------------------
# Library: scanning + background thumbnail workers
# --------------------------------------------------------------------------

class Library:
    def __init__(self):
        self.scan_lock = threading.Lock()
        self.scanning = False
        self.last_scan = None
        self.last_scan_secs = None
        self.q: queue.Queue = queue.Queue()
        self.inflight: set = set()
        self.inflight_lock = threading.Lock()
        self.wake = threading.Event()
        self.scan_again = False
        # Held while a file and its database entry change together, and while a
        # scan writes its results, so neither sees the other half done.
        self.files_lock = threading.Lock()
        self.touched_dirs = {}   # the same for renamed folders
        self.touched = {}   # paths renamed or deleted in the web page -> when

    def touch(self, *paths):
        """Tell a running scan that what it saw at these paths is out of date."""
        now = time.time()
        old = {p: t for p, t in self.touched.items() if t > now - 86400}
        self.touched = {**old, **{p: now for p in paths}}

    # -- scanning -------------------------------------------------------
    def walk(self):
        found = {}
        for root in CFG.roots:
            def onerror(e):
                log.warning("cannot read %s: %s", getattr(e, "filename", "?"), e)
            for dirpath, dirnames, filenames in os.walk(root, onerror=onerror, followlinks=CFG.follow_symlinks):
                dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS]
                for fn in filenames:
                    if fn.startswith(PART_PREFIX) and fn.endswith(PART_SUFFIX):
                        # Left over from an upload that was never finished.
                        p = os.path.join(dirpath, fn)
                        try:
                            if os.stat(p).st_mtime < time.time() - 2 * UPLOAD_KEEP:
                                os.remove(p)
                        except OSError:
                            pass
                        continue
                    if fn.startswith("."):
                        continue
                    if os.path.splitext(fn)[1].lower() not in VIDEO_EXTS:
                        continue
                    p = os.path.join(dirpath, fn)
                    try:
                        st = os.stat(p)
                    except OSError:
                        continue
                    if not stat.S_ISREG(st.st_mode) or st.st_size == 0:
                        continue
                    found[p] = (root, os.path.relpath(p, root), st.st_size, st.st_mtime)
        return found

    def scan(self) -> bool:
        if not self.scan_lock.acquire(blocking=False):
            return False
        self.scanning = True
        t0 = time.time()
        try:
            self._scan()
        except Exception:
            log.exception("scan failed")
        finally:
            self.scanning = False
            self.last_scan = time.time()
            self.last_scan_secs = round(self.last_scan - t0, 1)
            self.scan_lock.release()
        self.enqueue_pending()
        if self.scan_again:
            self.scan_again = False
            return self.scan()
        return True

    def index_file(self, path, root):
        """Add one finished upload right away. Returns its id, or None if a running scan will pick it up."""
        if not self.scan_lock.acquire(timeout=2):
            self.scan_again = True
            if not self.scan_lock.acquire(blocking=False):
                return None
        try:
            st = os.stat(path)
            con = connect()
            try:
                with con:
                    con.execute("INSERT OR IGNORE INTO videos(path, root, rel, name, size, mtime, fp, added) "
                                "VALUES(?,?,?,?,?,?,?,?)",
                                (path, root, os.path.relpath(path, root), os.path.basename(path), st.st_size,
                                 st.st_mtime, fingerprint(path, st.st_size), time.time()))
                    # A file of that name was here before and got deleted: start over with the new content.
                    con.execute("UPDATE videos SET missing=0, state=0, size=?, mtime=?, fp=?, added=? "
                                "WHERE path=? AND missing=1",
                                (st.st_size, st.st_mtime, fingerprint(path, st.st_size), time.time(), path))
                vid = con.execute("SELECT id FROM videos WHERE path=?", (path,)).fetchone()[0]
            finally:
                con.close()
        finally:
            self.scan_lock.release()
        self.enqueue_pending()
        return vid

    def _scan(self):
        started = time.time()

        def stale(p):
            return self.touched.get(p, 0) >= started or any(
                t >= started and p.startswith(d) for d, t in self.touched_dirs.items())
        found = self.walk()
        con = connect()
        try:
            existing = {r["path"]: r for r in con.execute("SELECT id, path, root, rel, size, mtime, missing, fp FROM videos")}
            gone = {p: r for p, r in existing.items() if p not in found and not r["missing"] and not stale(p)}
            by_fp = {}
            for r in existing.values():
                if r["fp"] and (r["missing"] or r["path"] in gone):
                    by_fp.setdefault(r["fp"], []).append(r)

            # Fingerprint new/changed files before opening the write transaction.
            new, changed = [], []
            for p, info in found.items():
                r = existing.get(p)
                if r is None:
                    new.append((p, info, fingerprint(p, info[2])))
                elif r["size"] != info[2] or abs(r["mtime"] - info[3]) > 1:
                    changed.append((p, info, fingerprint(p, info[2]), r["id"]))

            now = time.time()
            n_new = n_moved = n_back = 0
            with self.files_lock, con:
                for p, (root, rel, size, mtime), fp in new:
                    if stale(p):
                        continue
                    cand = by_fp.get(fp) if fp else None
                    name = os.path.basename(p)
                    if cand:
                        old = cand.pop(0)
                        con.execute("UPDATE videos SET path=?, root=?, rel=?, name=?, mtime=?, missing=0 WHERE id=?",
                                    (p, root, rel, name, mtime, old["id"]))
                        gone.pop(old["path"], None)
                        n_moved += 1
                    else:
                        con.execute("INSERT INTO videos(path, root, rel, name, size, mtime, fp, added) "
                                    "VALUES(?,?,?,?,?,?,?,?)", (p, root, rel, name, size, mtime, fp, now))
                        n_new += 1
                for p, (root, rel, size, mtime), fp, vid in changed:
                    con.execute("UPDATE videos SET size=?, mtime=?, fp=?, state=0, missing=0 WHERE id=?",
                                (size, mtime, fp, vid))
                for p, r in existing.items():
                    # Same file, but the configured media folders were rearranged.
                    if p in found and (r["root"], r["rel"]) != found[p][:2]:
                        con.execute("UPDATE videos SET root=?, rel=? WHERE id=?", (*found[p][:2], r["id"]))
                    if p in found and r["missing"]:
                        con.execute("UPDATE videos SET missing=0 WHERE id=?", (r["id"],))
                        n_back += 1
                for r in gone.values():
                    if stale(r["path"]):
                        continue
                    con.execute("UPDATE videos SET missing=1 WHERE id=?", (r["id"],))
            log.info("scan: %d files | %d new, %d changed, %d moved, %d reappeared, %d missing",
                     len(found), n_new, len(changed), n_moved, n_back, len(gone))
        finally:
            con.close()

    def scan_loop(self):
        while True:
            self.scan()
            if not CFG.rescan_minutes:
                return
            self.wake.wait(CFG.rescan_minutes * 60)
            self.wake.clear()

    def rescan_async(self) -> bool:
        if self.scanning:
            return False
        threading.Thread(target=self.scan, daemon=True).start()
        return True

    # -- processing -----------------------------------------------------
    def enqueue_pending(self):
        con = connect()
        try:
            ids = [r[0] for r in con.execute(
                "SELECT id FROM videos WHERE state=0 AND missing=0 ORDER BY added DESC, id DESC")]
        finally:
            con.close()
        with self.inflight_lock:
            for i in ids:
                if i not in self.inflight:
                    self.inflight.add(i)
                    self.q.put(i)

    def worker(self):
        con = connect()
        while True:
            vid = self.q.get()
            try:
                self.process(con, vid)
            except Exception:
                log.exception("processing video %s failed", vid)
            finally:
                with self.inflight_lock:
                    self.inflight.discard(vid)

    def process(self, con, vid):
        row = con.execute("SELECT * FROM videos WHERE id=?", (vid,)).fetchone()
        if not row or row["missing"] or row["state"] != 0:
            return
        path = row["path"]
        info = probe(path) or {}
        dur = info.get("duration") or 0
        ok = bool(info.get("vcodec")) and grab_frame(path, min(dur * 0.2, max(dur - 1, 0)) if dur else 3, thumb_path(vid))
        if not ok:
            now = con.execute("SELECT path FROM videos WHERE id=?", (vid,)).fetchone()
            if not now:
                return
            if now["path"] != path:   # renamed while we were reading it
                return self.process(con, vid)
        sprite = bool(ok and CFG.sprites and dur and dur > 2 and make_sprite(path, dur, sprite_path(vid)))
        with con:
            con.execute(
                "UPDATE videos SET state=?, thumb_v=?, has_sprite=?, duration=?, width=?, height=?, "
                "vcodec=?, acodec=?, pix_fmt=?, bitrate=? WHERE id=?",
                (1 if ok else 2, int(time.time()), int(sprite), info.get("duration"), info.get("width"),
                 info.get("height"), info.get("vcodec"), info.get("acodec"), info.get("pix_fmt"),
                 info.get("bitrate"), vid))
        log.debug("processed %s (%s)", row["rel"], "ok" if ok else "failed")

    def start(self):
        for i in range(max(1, CFG.workers)):
            threading.Thread(target=self.worker, name=f"worker-{i}", daemon=True).start()
        threading.Thread(target=self.scan_loop, name="scanner", daemon=True).start()


LIB = Library()


# --------------------------------------------------------------------------
# Search
# --------------------------------------------------------------------------

def norm_tag(s: str) -> str:
    s = s.strip().lstrip("#").strip().lower()
    s = re.sub(r"\s+", "-", s)
    s = s.replace(",", "")
    return s[:64]


def like_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def tokenize(q: str):
    try:
        return shlex.split(q)
    except ValueError:
        return q.split()


_HAS_TAG = "EXISTS (SELECT 1 FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id AND t.name {op} ?{esc})"


# Filters look like "key:value". Several values separated by commas mean "any of
# these"; different filters combine with AND. The Filters panel in the web page
# writes the same text into the search box.

_FILTER_KEYS = {
    "dur": "dur", "length": "dur", "size": "size", "res": "res", "ratio": "ratio", "aspect": "ratio",
    "shape": "shape", "format": "format", "ext": "format", "codec": "codec", "video": "codec", "audio": "audio",
    "added": "added", "date": "date", "is": "is",
}
_CMP_RX = re.compile(r"(dur|length|size|res|date|added)(>=|<=|>|<)(.+)")
_CODEC_ALIAS = {"h.264": "h264", "avc": "h264", "x264": "h264", "h.265": "hevc", "h265": "hevc", "x265": "hevc",
                "xvid": "mpeg4", "divx": "mpeg4", "mpeg2": "mpeg2video", "mpeg1": "mpeg1video"}
_DUR_UNIT = {"s": 1, "m": 60, "h": 3600}
_SIZE_UNIT = {"k": 1024, "m": 1024 ** 2, "g": 1024 ** 3, "t": 1024 ** 4}
_AGE_UNIT = {"h": 3600, "d": 86400, "w": 7 * 86400, "m": 30 * 86400, "y": 365 * 86400}

_ASPECT = "(v.width*1.0/v.height)"
_HAS_DIM = "(v.width>0 AND v.height>0)"
RATIOS = {   # name: lowest and highest width/height that count as it
    "21:9": (2.15, 2.60), "16:9": (1.72, 1.86), "4:3": (1.29, 1.38),
    "3:4": (0.725, 0.775), "9:16": (0.54, 0.58),
}
# By either side, so a 1920x800 film counts as 1080p and an upright phone video too.
RES_LEVELS = {"sd": 0, "720p": 1, "1080p": 2, "1440p": 3, "4k": 4}
_RES_ALIAS = {"hd": "720p", "fhd": "1080p", "fullhd": "1080p", "2k": "1440p", "qhd": "1440p", "uhd": "4k",
              "2160p": "4k", "480p": "sd", "720": "720p", "1080": "1080p", "1440": "1440p", "2160": "4k"}
_RES_LEVEL = ("(CASE WHEN v.width IS NULL OR v.height IS NULL THEN NULL "
              "WHEN max(v.width,v.height)>=3500 OR min(v.width,v.height)>=2000 THEN 4 "
              "WHEN max(v.width,v.height)>=2400 OR min(v.width,v.height)>=1400 THEN 3 "
              "WHEN max(v.width,v.height)>=1800 OR min(v.width,v.height)>=1000 THEN 2 "
              "WHEN max(v.width,v.height)>=1200 OR min(v.width,v.height)>=700 THEN 1 ELSE 0 END)")


class BadFilter(ValueError):
    pass


def _seconds(s) -> float:
    m = re.fullmatch(r"(?:(\d+):)?(\d+):(\d\d)", s)
    if m:
        return int(m.group(1) or 0) * 3600 + int(m.group(2)) * 60 + int(m.group(3))
    if re.fullmatch(r"\d+(\.\d+)?", s):
        return float(s) * 60
    if re.fullmatch(r"(\d+(\.\d+)?[smh])+", s):
        return sum(float(n) * _DUR_UNIT[u] for n, u in re.findall(r"([\d.]+)([smh])", s))
    raise BadFilter(s)


def _bytes(s) -> float:
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(?:([kmgt])i?b?)?", s)
    if not m:
        raise BadFilter(s)
    return float(m.group(1)) * _SIZE_UNIT[m.group(2) or "m"]


def _day(s):
    """'2024', '2024-06' or '2024-06-15' -> (start, end) as timestamps."""
    m = re.fullmatch(r"(\d{4})(?:-(\d\d?))?(?:-(\d\d?))?", s)
    if not m:
        raise BadFilter(s)
    y, mo, d = int(m.group(1)), int(m.group(2) or 1), int(m.group(3) or 1)
    try:
        time.strptime(f"{y}-{mo}-{d}", "%Y-%m-%d")
        nxt = (y, mo, d + 1) if m.group(3) else (y, mo + 1, 1) if m.group(2) else (y + 1, 1, 1)
        return (time.mktime((y, mo, d, 0, 0, 0, 0, 0, -1)), time.mktime(nxt + (0, 0, 0, 0, 0, -1)))
    except (ValueError, OverflowError):
        raise BadFilter(s)


def _age(s) -> float:
    m = re.fullmatch(r"(\d{1,5})([hdwmy]?)", s)
    if not m:
        raise BadFilter(s)
    return time.time() - int(m.group(1)) * _AGE_UNIT[m.group(2) or "d"]


def _res_level(s) -> int:
    s = _RES_ALIAS.get(s, s)
    if s not in RES_LEVELS:
        raise BadFilter(s)
    return RES_LEVELS[s]


def _between(col, lo, hi):
    parts, params = [], []
    if lo is not None:
        parts.append(f"{col} >= ?")
        params.append(lo)
    if hi is not None:
        parts.append(f"{col} < ?")
        params.append(hi)
    if not parts:
        raise BadFilter("empty range")
    return "(" + " AND ".join(parts) + ")", params


def filter_value(key, val):
    """SQL and params for one value of a filter. Raises BadFilter for nonsense."""
    if key in ("dur", "size"):
        lo, dash, hi = val.partition("-")
        if not dash:
            raise BadFilter(val)
        conv = _seconds if key == "dur" else _bytes
        return _between("v.duration" if key == "dur" else "v.size", conv(lo) if lo else None, conv(hi) if hi else None)
    if key == "res":
        return f"{_RES_LEVEL} = ?", [_res_level(val)]
    if key == "ratio":
        if val == "other":
            return (f"({_HAS_DIM} AND NOT (" + " OR ".join([f"{_ASPECT} BETWEEN ? AND ?"] * len(RATIOS)) + "))",
                    [x for r in RATIOS.values() for x in r])
        if val in RATIOS:
            lo, hi = RATIOS[val]
        else:
            m = re.fullmatch(r"(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)", val)
            if not m or not float(m.group(1)) or not float(m.group(2)):
                raise BadFilter(val)
            r = float(m.group(1)) / float(m.group(2))
            lo, hi = r * 0.97, r * 1.03
        return f"({_HAS_DIM} AND {_ASPECT} BETWEEN ? AND ?)", [lo, hi]
    if key == "shape":
        cond = {"landscape": "> 1.03", "portrait": "< 0.97", "square": "BETWEEN 0.97 AND 1.03"}.get(val)
        if not cond:
            raise BadFilter(val)
        return f"({_HAS_DIM} AND {_ASPECT} {cond})", []
    if key == "format":
        return "file_ext(v.name) = ?", [val.lstrip(".")]
    if key == "codec":
        return "v.vcodec = ?", [_CODEC_ALIAS.get(val, val)]
    if key == "audio":
        if val == "none":
            return "(v.acodec IS NULL AND v.state=1)", []
        return "v.acodec = ?", [val]
    if key == "added":
        return "v.added >= ?", [_age(val)]
    if key == "date":
        lo, dots, hi = val.partition("..")
        if not dots:
            return _between("v.mtime", *_day(val))
        return _between("v.mtime", _day(lo)[0] if lo else None, _day(hi)[1] if hi else None)
    if key == "is":
        clause = {"untagged": "NOT EXISTS (SELECT 1 FROM video_tags vt WHERE vt.video_id=v.id)",
                  "new": "v.views=0", "unwatched": "v.views=0", "watched": "v.views>0", "broken": "v.state=2"}.get(val)
        if clause:
            return f"({clause})", []
    raise BadFilter(val)


def _compare(key, op, val):
    if key == "dur":
        return f"v.duration {op} ?", [_seconds(val)]
    if key == "size":
        return f"v.size {op} ?", [_bytes(val)]
    if key == "res":
        return f"{_RES_LEVEL} {op} ?", [_res_level(val)]
    if key == "added":   # added<7d: less than 7 days ago
        return f"v.added {op.translate(str.maketrans('<>', '><'))} ?", [_age(val)]
    start, end = _day(val)
    return f"v.mtime {'>=' if op in ('>', '>=') else '<'} ?", [end if op in (">", "<=") else start]


def parse_filter(low):
    """(key, sql, params) if the lowercase token is a filter, else None. sql is None while it's incomplete."""
    m = _CMP_RX.fullmatch(low)
    try:
        if m:
            key = _FILTER_KEYS[m.group(1)]
            sql, params = _compare(key, m.group(2), m.group(3))
            return key, sql, params
        name, colon, rest = low.partition(":")
        key = _FILTER_KEYS.get(name)
        if not colon or not key:
            return None
        vals = [x for x in rest.split(",") if x][:50]
        if not vals:
            return key, None, []
        parts = [filter_value(key, x) for x in vals]
        return key, "(" + " OR ".join(p[0] for p in parts) + ")", [x for p in parts for x in p[1]]
    except BadFilter:
        return key, "0", []   # not a value we understand: matches nothing


def build_filter(q: str, include_hidden: bool = False, skip=None):
    """WHERE clause for a search. skip leaves out one kind of filter (used for the counts)."""
    where, params = ["v.missing=0"], []
    if not include_hidden:
        hc, hp = hidden_clause()
        if hc:
            where.append(hc)
            params += hp
    for tok in tokenize(q or ""):
        neg = False
        if tok.startswith("-") and len(tok) > 1:
            neg, tok = True, tok[1:]
        low = tok.lower()
        flt = parse_filter(low)
        if low.startswith("tag:") or tok.startswith("#"):
            name = norm_tag(tok[4:] if low.startswith("tag:") else tok[1:])
            if not name:
                continue
            clause = _HAS_TAG.format(op="=", esc="")
            params.append(name)
        elif low.startswith(("folder:", "in:")):
            f = tok.split(":", 1)[1].strip("/")
            if not f:
                continue
            clause = "(v.rel LIKE ? ESCAPE '\\' OR v.rel LIKE ? ESCAPE '\\')"
            params += [like_escape(f) + "/%", "%/" + like_escape(f) + "/%"]
        elif flt:
            key, clause, fp = flt
            if clause is None or (key == skip and not neg):
                continue
            params += fp
        else:
            pat = "%" + like_escape(tok) + "%"
            clause = "(v.rel LIKE ? ESCAPE '\\' OR " + _HAS_TAG.format(op="LIKE", esc=" ESCAPE '\\'") + ")"
            params += [pat, pat]
        # COALESCE: "-codec:h264" should keep videos whose codec is unknown
        where.append(f"NOT COALESCE({clause}, 0)" if neg else clause)
    return " AND ".join(where), params


# What the Filters panel offers. Formats and codecs come from the library itself.
FACETS = {
    "dur": ["-1m", "1m-5m", "5m-20m", "20m-1h", "1h-"],
    "res": ["4k", "1440p", "1080p", "720p", "sd"],
    "shape": ["landscape", "portrait", "square"],
    "ratio": ["16:9", "21:9", "4:3", "9:16", "3:4", "other"],
    "size": ["-10m", "10m-100m", "100m-1g", "1g-5g", "5g-"],
    "added": ["1d", "7d", "30d", "365d"],
    "is": ["new", "watched", "untagged", "broken"],
}
FACET_COLUMNS = {"format": "file_ext(v.name)", "codec": "v.vcodec", "audio": "v.acodec"}


def facet_counts(con, q):
    """For each filter: how many videos each option would show, given the rest of the search."""
    out = {}
    for key, values in FACETS.items():
        where, params = build_filter(q, skip=key)
        parts = [filter_value(key, x) for x in values]
        sums = ", ".join(f"COUNT(CASE WHEN {p[0]} THEN 1 END)" for p in parts)
        row = con.execute(f"SELECT {sums} FROM videos v WHERE {where}", [x for p in parts for x in p[1]] + params).fetchone()
        out[key] = [{"value": x, "count": n} for x, n in zip(values, row)]
    for key, col in FACET_COLUMNS.items():
        where, params = build_filter(q, skip=key)
        out[key] = [{"value": r[0], "count": r[1]} for r in con.execute(
            f"SELECT {col} AS x, COUNT(*) AS n FROM videos v WHERE {where} AND {col} IS NOT NULL "
            "GROUP BY x ORDER BY n DESC, x LIMIT 40", params)]
        if key == "audio":
            silent = filter_value("audio", "none")[0]
            n = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {where} AND {silent}", params).fetchone()[0]
            if n:
                out[key].append({"value": "none", "count": n})
    return out


SORTS = {
    "added": "v.added DESC, v.id DESC",
    "date": "v.mtime DESC, v.id DESC",
    "date_asc": "v.mtime ASC, v.id ASC",
    "name": "v.name COLLATE NOCASE ASC, v.id",
    "name_desc": "v.name COLLATE NOCASE DESC, v.id",
    "duration": "v.duration DESC, v.id",
    "duration_asc": "v.duration IS NULL, v.duration ASC, v.id",
    "size": "v.size DESC, v.id",
    "size_asc": "v.size ASC, v.id",
    "res": "v.width IS NULL, v.width*v.height DESC, v.id",
    "views": "v.views DESC, v.last_viewed DESC, v.id",
    "recent": "v.last_viewed IS NULL, v.last_viewed DESC, v.id",
    "folder": "v.rel COLLATE NOCASE ASC, v.id",
}

LIST_COLS = ("v.id, v.name, v.rel, v.duration, v.width, v.height, v.size, v.mtime, v.state, v.thumb_v, "
             "v.has_sprite, v.views, (SELECT group_concat(t.name, char(31)) FROM video_tags vt "
             "JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id) AS tags")


def item(r) -> dict:
    tags = sorted(r["tags"].split("\x1f")) if r["tags"] else []
    return {
        "id": r["id"], "name": r["name"], "rel": r["rel"], "duration": r["duration"],
        "width": r["width"], "height": r["height"], "size": r["size"], "mtime": r["mtime"],
        "state": r["state"], "views": r["views"], "tags": tags,
        "thumb": f"/thumbs/{r['id']}.jpg?v={r['thumb_v']}" if r["state"] == 1 else None,
        "sprite": f"/sprites/{r['id']}.jpg?v={r['thumb_v']}" if r["has_sprite"] else None,
    }


def video_tags(con, vid):
    return [r[0] for r in con.execute(
        "SELECT t.name FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=? ORDER BY t.name", (vid,))]


def ensure_tag(con, name) -> int:
    con.execute("INSERT OR IGNORE INTO tags(name) VALUES(?)", (name,))
    return con.execute("SELECT id FROM tags WHERE name=?", (name,)).fetchone()[0]


def drop_orphan_tags(con):
    con.execute("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM video_tags)")


def parse_tags(value) -> list:
    if isinstance(value, str):
        value = [value]
    out = []
    for item_ in value or []:
        for t in str(item_).split(","):
            n = norm_tag(t)
            if n and n not in out:
                out.append(n)
    return out


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


ROUTES = []


def route(method, pattern):
    def deco(fn):
        ROUTES.append((method, re.compile(pattern), fn))
        return fn
    return deco


class Handler(BaseHTTPRequestHandler):
    server_version = f"VidShelf/{__version__}"
    protocol_version = "HTTP/1.1"
    timeout = 300

    # -- plumbing -------------------------------------------------------
    def log_message(self, fmt, *args):
        log.debug("%s - %s", self.address_string(), fmt % args)

    def do_GET(self):
        self.head = False
        self.dispatch("GET")

    def do_HEAD(self):
        self.head = True
        self.dispatch("GET")

    def do_POST(self):
        self.head = False
        self.dispatch("POST")

    def do_DELETE(self):
        self.head = False
        self.dispatch("DELETE")

    def cookie(self, name):
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                return v
        return None

    def session_header(self, token: str) -> dict:
        """Set-Cookie header for a new session, or to clear it when token is empty."""
        c = f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_DAYS * 86400 if token else 0}"
        if self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower() == "https":
            c += "; Secure"
        return {"Set-Cookie": c}

    def authorized(self) -> bool:
        return CFG.no_login or session_valid(self.db(), self.cookie(SESSION_COOKIE))

    def dispatch(self, method):
        parts = urllib.parse.urlsplit(self.path)
        self.query = urllib.parse.parse_qs(parts.query)
        path = urllib.parse.unquote(parts.path)
        try:
            n = max(0, int(self.headers.get("Content-Length") or 0))
        except ValueError:
            self.send_error(400)
            return
        self.length = n
        self.body = b""
        if method == "POST" and UPLOAD_CHUNK_RX.fullmatch(path):
            # The handler streams this body to disk itself. Until it has read all
            # of it, the connection can't be reused.
            self.close_connection = True
        elif n > 1_000_000:
            self.send_error(413)
            return
        elif n:
            self.body = self.rfile.read(n)
        self.con = None
        try:
            if (method, path) not in PUBLIC and not self.authorized():
                self.send_json({"error": "login required"}, 401)
                return
            for m, rx, fn in ROUTES:
                if m != method:
                    continue
                mt = rx.fullmatch(path)
                if mt:
                    try:
                        fn(self, *mt.groups())
                    except ApiError as e:
                        self.send_json({"error": e.msg}, e.status)
                    except (BrokenPipeError, ConnectionResetError, TimeoutError):
                        self.close_connection = True
                    except Exception:
                        log.exception("error handling %s %s", method, self.path)
                        self.close_connection = True
                        try:
                            self.send_json({"error": "internal error"}, 500)
                        except Exception:
                            pass
                    return
            self.send_json({"error": "not found"}, 404)
        finally:
            if self.con is not None:
                self.con.close()

    def db(self) -> sqlite3.Connection:
        if self.con is None:
            self.con = connect()
        return self.con

    def arg(self, name, default=None):
        v = self.query.get(name)
        return v[0] if v else default

    def json_body(self) -> dict:
        try:
            d = json.loads(self.body or b"{}")
        except ValueError:
            raise ApiError(400, "invalid JSON")
        if not isinstance(d, dict):
            raise ApiError(400, "expected an object")
        return d

    def send_bytes(self, body: bytes, ctype: str, status=200, cache="no-cache", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if not self.head:
            self.wfile.write(body)

    def send_json(self, obj, status=200, extra=None):
        self.send_bytes(json.dumps(obj, separators=(",", ":")).encode(), "application/json", status, "no-store", extra)

    def send_file(self, path, ctype, cache="no-cache", disposition=None):
        try:
            f = open(path, "rb")
        except OSError:
            raise ApiError(404, "file not found")
        with f:
            size = os.fstat(f.fileno()).st_size
            start, end, status = 0, size - 1, 200
            rng = self.headers.get("Range")
            if rng:
                m = re.fullmatch(r"\s*bytes=(\d*)-(\d*)\s*", rng)
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
                    else:
                        start, end = max(0, size - int(m.group(2))), size - 1
                    if start > end or start >= size:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    status = 206
            length = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", cache)
            if disposition:
                self.send_header("Content-Disposition", disposition)
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self.head:
                return
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(262144, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def video_row(self, vid):
        row = self.db().execute("SELECT * FROM videos WHERE id=?", (int(vid),)).fetchone()
        if not row:
            raise ApiError(404, "no such video")
        return row


# -- static ---------------------------------------------------------------

@route("GET", r"/")
def r_index(h):
    # Same URL either way, so bookmarked searches (in the #hash) survive the login.
    page = "index.html" if h.authorized() else "login.html"
    h.send_file(os.path.join(STATIC_DIR, page), STATIC_MIME[".html"], "no-store")


# -- login ----------------------------------------------------------------

# Everything else needs a valid session.
PUBLIC = {
    ("GET", "/"), ("GET", "/static/style.css"), ("GET", "/static/login.js"),
    ("GET", "/api/auth"), ("POST", "/api/login"), ("POST", "/api/setup"),
}


def _credentials(h):
    """JSON body, refusing anything another website could submit as a plain form."""
    # Requiring JSON means other websites can't submit these forms for you (CSRF).
    if h.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
        raise ApiError(415, "expected application/json")
    return h.json_body()


def _new_user_password(user, password):
    user = str(user or "").strip()
    password = str(password or "")
    if not user or len(user) > 64:
        raise ApiError(400, "Please enter a username")
    if len(password) < MIN_PASSWORD:
        raise ApiError(400, f"The password needs at least {MIN_PASSWORD} characters")
    if len(password) > 1024:
        raise ApiError(400, "That password is too long")
    return user, password


def _throttled_check(h, login, user, password) -> bool:
    ip = h.client_address[0]
    wait = THROTTLE.take(ip)
    if wait:
        raise ApiError(429, f"Too many wrong attempts. Try again in {(wait + 59) // 60} min.")
    ok = check_login(login, str(user or "")[:256], str(password or "")[:1024])
    if ok:
        THROTTLE.clear(ip)
    else:
        log.warning("failed login attempt from %s", ip)
    return ok


@route("GET", r"/api/auth")
def r_auth(h):
    login = get_login(h.db())
    ok = h.authorized()
    h.send_json({
        "authenticated": ok, "login_enabled": not CFG.no_login,
        "setup": login is None and not CFG.no_login, "min_password": MIN_PASSWORD,
        "user": login["user"] if ok and login and not CFG.no_login else None,
        "managed": CFG.managed_login if ok else None,
        "avatar": avatar_url() if ok else None,
    })


def avatar_path():
    return os.path.join(CFG.data, "avatar.png")


def avatar_url():
    try:
        return f"/api/account/avatar?v={os.stat(avatar_path()).st_mtime_ns}"
    except OSError:
        return None


@route("GET", r"/api/account/avatar")
def r_avatar(h):
    h.send_file(avatar_path(), "image/png", "private, max-age=31536000, immutable")


@route("POST", r"/api/account/avatar")
def r_set_avatar(h):
    """The page crops and shrinks the picture first and always sends a small PNG."""
    if CFG.no_login:
        raise ApiError(409, "Login is turned off")
    if h.headers.get("Content-Type", "").split(";")[0].strip().lower() != "image/png":
        raise ApiError(415, "expected image/png")
    b = h.body
    if b[:8] != b"\x89PNG\r\n\x1a\n" or b[12:16] != b"IHDR" or len(b) < 45:
        raise ApiError(400, "That's not a PNG picture")
    if not all(0 < int.from_bytes(b[i:i + 4], "big") <= 512 for i in (16, 20)):
        raise ApiError(400, "That picture is too large")
    tmp = avatar_path() + f".{secrets.token_hex(4)}.tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(b)
        os.replace(tmp, avatar_path())
    except OSError as e:
        raise ApiError(500, f"Could not save the picture: {e.strerror}")
    h.send_json({"avatar": avatar_url()})


@route("DELETE", r"/api/account/avatar")
def r_delete_avatar(h):
    try:
        os.remove(avatar_path())
    except FileNotFoundError:
        pass
    h.send_json({"avatar": None})


_SETUP_LOCK = threading.Lock()


@route("POST", r"/api/setup")
def r_setup(h):
    """Create the account. Only possible while there is none."""
    body = _credentials(h)
    user, password = _new_user_password(body.get("user"), body.get("password"))
    con = h.db()
    with _SETUP_LOCK:
        if CFG.no_login or get_login(con):
            raise ApiError(409, "An account already exists. Reload the page to log in.")
        replace_login(con, user, password)
    log.info("account created for '%s'", user)
    h.send_json({"ok": True}, extra=h.session_header(new_session(con)))


@route("POST", r"/api/login")
def r_login(h):
    body = _credentials(h)
    con = h.db()
    login = get_login(con)
    if not login:
        raise ApiError(409, "No account yet. Reload the page to create one.")
    if not _throttled_check(h, login, body.get("user"), body.get("password")):
        raise ApiError(403, "Wrong username or password")
    h.send_json({"ok": True}, extra=h.session_header(new_session(con)))


@route("POST", r"/api/logout")
def r_logout(h):
    con = h.db()
    with con:
        con.execute("DELETE FROM sessions WHERE token_hash=?", (_token_hash(h.cookie(SESSION_COOKIE) or ""),))
    h.send_json({"ok": True}, extra=h.session_header(""))


@route("POST", r"/api/account")
def r_account(h):
    """Change username and/or password. Signs out all other devices."""
    body = _credentials(h)
    con = h.db()
    login = get_login(con)
    if CFG.no_login or not login:
        raise ApiError(409, "Login is turned off")
    if CFG.managed_login:
        raise ApiError(409, "The login is set in the server configuration (VIDSHELF_PASSWORD)")
    if not _throttled_check(h, login, login["user"], body.get("current")):
        raise ApiError(403, "The current password is wrong")
    user, password = _new_user_password(body.get("user"), body.get("password") or body.get("current"))
    replace_login(con, user, password)
    h.send_json({"ok": True, "user": user}, extra=h.session_header(new_session(con)))


@route("GET", r"/static/([A-Za-z0-9_.\-]+)")
def r_static(h, name):
    p = os.path.join(STATIC_DIR, name)
    if not os.path.isfile(p):
        raise ApiError(404, "not found")
    h.send_file(p, STATIC_MIME.get(os.path.splitext(name)[1], "application/octet-stream"))


@route("GET", r"/thumbs/(\d+)\.jpg")
def r_thumb(h, vid):
    h.send_file(thumb_path(int(vid)), "image/jpeg", "private, max-age=31536000, immutable")


@route("GET", r"/sprites/(\d+)\.jpg")
def r_sprite(h, vid):
    h.send_file(sprite_path(int(vid)), "image/jpeg", "private, max-age=31536000, immutable")


# -- media ----------------------------------------------------------------

def read_mounts() -> list:
    try:
        with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as f:
            return [re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), line.split()[4]) for line in f]
    except (OSError, IndexError):   # not Linux
        return []


def find_mount_parents():
    """In a container: media roots that only hold mounted folders, with those mounts.

    /media itself then belongs to the container, so it isn't shown as a folder,
    and nothing may be uploaded to it: that would be lost with the container.
    """
    mounts = CFG.mounts = read_mounts()
    if os.environ.get("VIDSHELF_CONTAINER") != "1":
        return {}
    out = {}
    for root in CFG.roots:
        below = [m for m in mounts if m.startswith(root.rstrip(os.sep) + os.sep)]
        if below and root not in mounts:
            out[root] = below
    return out


def in_container_only(path, root) -> bool:
    mounts = CFG.mount_parents.get(root)
    return mounts is not None and not any(path == m or path.startswith(m + os.sep) for m in mounts)


def _check_in_roots(path):
    if not any(path == r or path.startswith(r.rstrip(os.sep) + os.sep) for r in CFG.roots):
        raise ApiError(403, "outside media roots")


@route("GET", r"/media/(\d+)(?:/.*)?")
def r_media(h, vid):
    row = h.video_row(vid)
    _check_in_roots(row["path"])
    ext = os.path.splitext(row["name"])[1].lower()
    disp = None
    if h.arg("dl"):
        disp = "attachment; filename*=UTF-8''" + urllib.parse.quote(row["name"])
    h.send_file(row["path"], MIME.get(ext, "application/octet-stream"), "private, max-age=3600", disp)


def copies_video(row) -> bool:
    """Live conversion can pass this picture through as it is (cheap)."""
    return row["vcodec"] == "h264" and row["pix_fmt"] in (None, "yuv420p", "yuvj420p")


def keyframes(path, start, length):
    """Times of the keyframes around start, at most length seconds after it. May include earlier ones."""
    def ask(*args):
        r = run([CFG.ffprobe, "-v", "error", *args, "-of", "json", path], 20)
        try:
            return json.loads(r.stdout)
        except (AttributeError, ValueError):
            return {}

    def num(x):
        try:
            return float(x)
        except (TypeError, ValueError):
            return None
    # recordings (.ts) often don't start at zero
    zero = num(ask("-show_entries", "format=start_time").get("format", {}).get("start_time")) or 0.0
    d = ask("-select_streams", "v:0", "-read_intervals", f"{max(0.0, start) + zero:.3f}%+{length}",
            "-show_entries", "packet=pts_time,flags")
    times = [num(x.get("pts_time")) for x in d.get("packets", []) if "K" in x.get("flags", "")]
    return sorted(max(0.0, x - zero) for x in times if x is not None)


@route("GET", r"/api/videos/(\d+)/seekpoint")
def r_seekpoint(h, vid):
    """Where a live conversion can really start for a jump to t.

    A picture that is passed through can only start at a keyframe, which may be
    seconds away. Small videos are re-encoded instead, to hit the exact spot.
    """
    row = h.video_row(vid)
    _check_in_roots(row["path"])
    try:
        t, cur = max(0.0, float(h.arg("t", "0"))), float(h.arg("from", "0"))
    except ValueError:
        raise ApiError(400, "bad time")
    exact = {"start": t, "query": f"t={t:.3f}&encode=1"}
    if t <= 0 or not copies_video(row):
        return h.send_json(exact)
    found = [k for k in keyframes(row["path"], t, 0.5) if k <= t + 0.5]
    if not found:   # some formats only find the next one, so start looking earlier
        found = [k for k in keyframes(row["path"], t - 15, 15.5) if k <= t + 0.5]
    if not found:
        return h.send_json(exact)
    start = found[-1]
    if t - start > 1.5 and (row["width"] or 0) * (row["height"] or 0) <= 1_000_000:
        return h.send_json(exact)
    if t > cur and start <= cur + 0.5:   # don't get stuck in front of a distant keyframe
        later = [k for k in keyframes(row["path"], t, 30) if k > t]
        if not later:
            return h.send_json(exact)
        start = later[0]
    # Files with an index: aim a little past the keyframe, or ffmpeg may pick the one
    # before. Streams without one: a little before it, as ffmpeg starts at the next.
    stream = os.path.splitext(row["name"])[1].lower() in (".ts", ".m2ts", ".mts", ".mpg", ".mpeg", ".vob")
    aim = max(0.0, start - 0.4) if stream else start + 0.2
    h.send_json({"start": start, "query": f"t={aim:.3f}"})


@route("GET", r"/stream/(\d+)")
def r_stream(h, vid):
    """On-the-fly transcode to fragmented MP4 for formats browsers can't play."""
    row = h.video_row(vid)
    _check_in_roots(row["path"])
    try:
        t = max(0.0, float(h.arg("t", "0")))
    except ValueError:
        t = 0.0
    cmd = [CFG.ffmpeg, "-nostdin", "-hide_banner", "-v", "error"]
    if t > 0:
        cmd += ["-ss", f"{t:.3f}"]
    cmd += ["-i", row["path"], "-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn"]
    force = h.arg("encode") == "1"
    if copies_video(row) and not force:
        cmd += ["-c:v", "copy"]
    else:
        cmd += ["-c:v", "libx264", "-preset", CFG.preset, "-crf", str(CFG.crf), "-pix_fmt", "yuv420p"]
        w, hh = row["width"], row["height"]
        if w and hh and max(w, hh) > CFG.max_dim:
            s = CFG.max_dim / max(w, hh)
            cmd += ["-vf", f"scale={int(w * s) // 2 * 2}:{int(hh * s) // 2 * 2}"]
        else:
            cmd += ["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2"]
    cmd += ["-c:a", "aac", "-b:a", "160k", "-ac", "2",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"]

    h.send_response(200)
    h.send_header("Content-Type", "video/mp4")
    h.send_header("Cache-Control", "no-store")
    h.send_header("Connection", "close")
    h.end_headers()
    h.close_connection = True
    if h.head:
        return
    h.connection.settimeout(900)  # paused players stop reading; give them a while
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    log.debug("transcode start %s t=%.1f", row["rel"], t)
    try:
        fd = proc.stdout.fileno()
        while True:
            chunk = os.read(fd, 262144)
            if not chunk:
                break
            h.wfile.write(chunk)
    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
        pass
    finally:
        proc.kill()
        proc.wait()
        log.debug("transcode end %s", row["rel"])


# -- uploads --------------------------------------------------------------
#
# start -> any number of chunks -> done. Data goes to a hidden .part file in the
# target folder and only gets its real name once complete, so a half-finished
# upload never shows up as a video. If the connection drops, the browser asks
# how much arrived and continues from there.

UPLOAD_CHUNK_RX = re.compile(r"/api/uploads/([A-Za-z0-9_-]+)/data")
UPLOAD_MAX_CHUNK = 32 * 1024 * 1024
UPLOAD_KEEP = 24 * 3600
PART_PREFIX, PART_SUFFIX = ".vidshelf-upload-", ".part"
UPLOADS: dict = {}
UPLOADS_LOCK = threading.Lock()


class Upload:
    def __init__(self, uid, folder, root, name, size, mtime):
        self.id, self.folder, self.root, self.name = uid, folder, root, name
        self.size, self.mtime = size, mtime
        self.part = os.path.join(folder, PART_PREFIX + uid + PART_SUFFIX)
        self.received = 0
        self.touched = time.time()
        self.done = None
        self.lock = threading.Lock()

    def info(self):
        return {"id": self.id, "received": self.received, "size": self.size, "done": self.done}


def _disk_error(e: OSError) -> ApiError:
    if e.errno in (errno.ENOSPC, errno.EDQUOT):
        return ApiError(507, "The disk on the server is full")
    if e.errno in (errno.EROFS, errno.EACCES, errno.EPERM):
        return ApiError(403, "VidShelf isn't allowed to write to that folder")
    if e.errno == errno.EBUSY:
        return ApiError(409, "Another folder is mounted there, so it can't be renamed")
    if e.errno == errno.ENAMETOOLONG:
        return ApiError(400, "That name is too long")
    return ApiError(500, f"Could not write the file: {e.strerror or e}")


def _match_owner(path, parent):
    """In Docker we run as root: give new files to whoever owns the folder."""
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        try:
            st = os.stat(parent)
            os.chown(path, st.st_uid, st.st_gid)
        except OSError:
            pass


def _clean_name(name) -> str:
    name = re.sub(r"[\x00-\x1f\x7f]", "", str(name or "")).replace("\\", "/").rsplit("/", 1)[-1]
    name = name.encode("utf-8", "ignore").decode().strip().lstrip(".").strip()
    return name


def _upload_dirs():
    """(path, root) of every folder below the media roots, in tree order."""
    for root in CFG.roots:
        for dirpath, dirnames, _ in os.walk(root, followlinks=CFG.follow_symlinks):
            dirnames[:] = sorted((d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS),
                                 key=str.lower)
            yield dirpath, root


def _upload_target(folder):
    """Check a folder sent by the browser. Returns (folder, root)."""
    if not isinstance(folder, str) or "\0" in folder:
        raise ApiError(400, "Choose a folder")
    folder = os.path.normpath(folder)
    _check_in_roots(folder)
    root = max((r for r in CFG.roots if folder == r or folder.startswith(r.rstrip(os.sep) + os.sep)), key=len)
    rel = os.path.relpath(folder, root)
    if rel != "." and any(p.startswith(".") or p in SKIP_DIRS for p in rel.split(os.sep)):
        raise ApiError(400, "VidShelf doesn't show videos from that folder")
    if not CFG.follow_symlinks and os.path.realpath(folder) != os.path.normpath(
            os.path.join(os.path.realpath(root), rel)):
        raise ApiError(403, "That folder is a link to somewhere else")
    if not os.path.isdir(folder):
        raise ApiError(404, "That folder doesn't exist any more")
    if in_container_only(folder, root):
        raise ApiError(400, "That folder isn't on your server, only inside the container. Choose another one.")
    return folder, root


def _drop_upload(up):
    with UPLOADS_LOCK:
        UPLOADS.pop(up.id, None)
    if not up.done:
        try:
            os.remove(up.part)
        except OSError:
            pass


def _purge_uploads():
    """Forget abandoned uploads, including .part files left by an earlier run."""
    old = time.time() - UPLOAD_KEEP
    with UPLOADS_LOCK:
        stale = [u for u in UPLOADS.values() if u.touched < old]
    for u in stale:
        with u.lock:
            _drop_upload(u)


def _get_upload(uid) -> Upload:
    with UPLOADS_LOCK:
        up = UPLOADS.get(uid)
    if not up:
        raise ApiError(404, "This upload is no longer known to the server. Please start it again.")
    return up


def _finish_upload(up):
    """Move the .part file to its real name without ever replacing an existing file."""
    if up.mtime:
        try:
            os.utime(up.part, (up.mtime, up.mtime))
        except (OSError, OverflowError):
            pass
    stem, ext = os.path.splitext(up.name)
    n = 0
    while True:
        name = f"{stem} ({n}){ext}" if n else up.name
        final = os.path.join(up.folder, name)
        try:
            os.close(os.open(final, os.O_CREAT | os.O_EXCL | os.O_WRONLY))  # reserve the name
            break
        except FileExistsError:
            n += 1
    try:
        os.replace(up.part, final)
    except OSError:
        os.remove(final)
        raise
    _match_owner(final, up.folder)
    vid = LIB.index_file(final, up.root)
    up.done = {"id": vid, "name": name}
    log.info("uploaded %s", final)


@route("GET", r"/api/uploads/folders")
def r_upload_folders(h):
    hidden = hidden_folders()
    out, readonly = [], 0
    for p, root in _upload_dirs():
        if in_container_only(p, root):
            continue
        if not os.access(p, os.W_OK | os.X_OK):
            readonly += 1
            continue
        rel = os.path.relpath(p, root)
        rel = "" if rel == "." else rel
        base = os.path.basename(root.rstrip(os.sep)) or root
        label = rel if root in CFG.mount_parents else f"{base}/{rel}" if rel else base
        out.append({"path": p, "rel": rel, "label": label,
                    "hidden": any(p == x or p.startswith(x.rstrip(os.sep) + os.sep) for x in hidden)})
        if len(out) >= 5000:
            break
    h.send_json({"folders": out, "readonly": readonly, "extensions": sorted(VIDEO_EXTS)})


@route("POST", r"/api/uploads")
def r_upload_start(h):
    body = _credentials(h)
    _purge_uploads()
    folder, root = _upload_target(body.get("folder"))
    name = _clean_name(body.get("name"))
    ext = os.path.splitext(name)[1].lower()
    if ext not in VIDEO_EXTS:
        raise ApiError(400, "That's not a video format VidShelf knows")
    if len(name.encode()) > 240:
        cut = name[:-len(ext)].encode()[:240 - len(ext)].decode("utf-8", "ignore").rstrip()
        name = cut + name[-len(ext):]
    try:
        size = int(body.get("size"))
        mtime = float(body.get("mtime") or 0)
    except (TypeError, ValueError):
        raise ApiError(400, "bad size")
    if size <= 0:
        raise ApiError(400, "The file is empty")
    sub = str(body.get("subfolder") or "").strip()
    if sub:
        clean = _clean_name(sub)
        if clean != sub or clean in SKIP_DIRS:
            raise ApiError(400, "The new folder's name can't contain / or \\ or start with a dot")
    try:
        if shutil.disk_usage(folder).free < size + 50 * 1024 * 1024:
            raise ApiError(507, "Not enough free space on the server for this file")
        if sub:
            parent, folder = folder, os.path.join(folder, sub)
            try:
                os.mkdir(folder)
                _match_owner(folder, parent)
            except FileExistsError:
                pass
            folder, root = _upload_target(folder)
        up = Upload(secrets.token_urlsafe(16), folder, root, name, size, mtime if mtime > 0 else 0)
        os.close(os.open(up.part, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o664))
    except OSError as e:
        raise _disk_error(e)
    with UPLOADS_LOCK:
        UPLOADS[up.id] = up
    h.send_json(up.info())


@route("GET", r"/api/uploads/([A-Za-z0-9_-]+)")
def r_upload_info(h, uid):
    h.send_json(_get_upload(uid).info())


@route("DELETE", r"/api/uploads/([A-Za-z0-9_-]+)")
def r_upload_cancel(h, uid):
    up = _get_upload(uid)
    with up.lock:
        _drop_upload(up)
    h.send_json({"ok": True})


@route("POST", UPLOAD_CHUNK_RX.pattern)
def r_upload_data(h, uid):
    up = _get_upload(uid)
    if h.length > UPLOAD_MAX_CHUNK:
        raise ApiError(413, "chunk too large")
    try:
        offset = int(h.arg("offset", ""))
    except ValueError:
        raise ApiError(400, "bad offset")
    if not up.lock.acquire(timeout=20):
        raise ApiError(409, "still busy with the previous part")
    try:
        with UPLOADS_LOCK:
            if up.id not in UPLOADS:
                raise ApiError(404, "This upload was cancelled")
        if up.done:
            return h.send_json(up.info())
        if offset != up.received or offset + h.length > up.size:
            raise ApiError(409, "unexpected position")
        left = h.length
        try:
            with open(up.part, "r+b", buffering=0) as f:
                f.seek(offset)
                while left:
                    try:
                        data = h.rfile.read1(min(left, 1 << 20))
                    except OSError:
                        data = b""
                    if not data:   # connection dropped: keep what we have
                        up.touched = time.time()
                        return
                    view = memoryview(data)
                    while view:
                        n = f.write(view)
                        view = view[n:]
                        up.received += n
                    left -= len(data)
            h.close_connection = h.headers.get("Connection", "").lower() == "close"
            up.touched = time.time()
            if up.received == up.size:
                _finish_upload(up)
        except OSError as e:
            raise _disk_error(e)
        h.send_json(up.info())
    finally:
        up.lock.release()


# -- rename and delete ----------------------------------------------------

def _file_row(con, item):
    """The video an action is meant for. The page also sends the path it was
    showing, so an outdated page can never hit a different file."""
    if not isinstance(item, dict) or not str(item.get("id", "")).isdigit():
        raise ApiError(400, "bad request")
    row = con.execute("SELECT * FROM videos WHERE id=?", (int(item["id"]),)).fetchone()
    if not row or row["rel"] != item.get("rel"):
        raise ApiError(409, "This video has changed in the meantime. Reload the page and try again.")
    _check_in_roots(row["path"])
    return row


@route("POST", r"/api/files/rename")
def r_rename_file(h):
    """Body: {id, rel, name}. name is without the extension, which always stays."""
    body = _credentials(h)
    con = h.db()
    row = _file_row(con, body)
    old, ext = row["path"], os.path.splitext(row["name"])[1]
    want = str(body.get("name") or "").strip()
    if ext and want.lower().endswith(ext.lower()):
        want = want[:-len(ext)].rstrip()
    if not want:
        raise ApiError(400, "Please enter a name")
    if _clean_name(want) != want:
        raise ApiError(400, "The name can't contain / or \\ or start with a dot")
    name = want + ext
    if len(name.encode()) > 240:
        raise ApiError(400, "That name is too long")
    if name == row["name"]:
        return h.send_json({"name": name, "rel": row["rel"]})
    new = os.path.join(os.path.dirname(old), name)
    if not os.path.lexists(old):
        raise ApiError(404, "The file isn't there any more")
    with LIB.files_lock:
        try:
            if name.lower() == row["name"].lower() and os.path.lexists(new) and os.path.samefile(old, new):
                os.rename(old, new)   # only upper/lower case changes, on a disk that ignores case
            else:
                try:
                    os.close(os.open(new, os.O_CREAT | os.O_EXCL | os.O_WRONLY))   # reserve the name
                except FileExistsError:
                    raise ApiError(409, "There's already a file with that name in this folder")
                try:
                    os.replace(old, new)
                except OSError:
                    os.remove(new)
                    raise
        except OSError as e:
            raise _disk_error(e)
        rel = os.path.join(os.path.dirname(row["rel"]), name)
        with con:
            con.execute("DELETE FROM videos WHERE path=? AND id<>?", (new, row["id"]))   # leftover of a file long gone
            con.execute("UPDATE videos SET path=?, rel=?, name=? WHERE id=?", (new, rel, name, row["id"]))
        LIB.touch(old, new)
    log.info("renamed %s -> %s", old, new)
    h.send_json({"name": name, "rel": rel})


@route("POST", r"/api/folders/rename")
def r_rename_folder(h):
    """Body: {path, name}. Everything inside keeps its tags, and hidden folders stay hidden."""
    body = _credentials(h)
    old, root = _upload_target(body.get("path"))
    name = str(body.get("name") or "").strip()
    if not name:
        raise ApiError(400, "Please enter a name")
    if _clean_name(name) != name:
        raise ApiError(400, "The name can't contain / or \\ or start with a dot")
    if name in SKIP_DIRS:
        raise ApiError(400, "VidShelf ignores folders with that name")
    if len(name.encode()) > 240:
        raise ApiError(400, "That name is too long")
    mounts = read_mounts()
    if old in CFG.roots or old in mounts:
        raise ApiError(409, "This folder's name comes from the server configuration (docker-compose.yml)")
    if any(m.startswith(old + os.sep) for m in mounts):
        # Linux would allow it, but Docker brings the old name back at the next start
        raise ApiError(409, "Another folder is mounted inside this one, so it can't be renamed here")
    new = os.path.join(os.path.dirname(old), name)
    a, b = old + os.sep, new + os.sep
    con = h.db()
    if new != old:
        with UPLOADS_LOCK:
            if any(not u.done and (u.folder + os.sep).startswith(a) for u in UPLOADS.values()):
                raise ApiError(409, "An upload into this folder is still running")
        with LIB.files_lock:
            try:
                same = name.lower() == os.path.basename(old).lower() and os.path.lexists(new) and os.path.samefile(old, new)
                if os.path.lexists(new) and not same:
                    raise ApiError(409, "There's already a folder or file with that name")
                os.rename(old, new)
            except OSError as e:
                raise _disk_error(e)
            ra, rb = os.path.relpath(old, root) + os.sep, os.path.relpath(new, root) + os.sep
            hidden = [b + x[len(a):] if x.startswith(a) else new if x == old else x for x in hidden_folders()]
            with con:
                # entries of files that disappeared from a former folder of that name
                con.execute("DELETE FROM videos WHERE path IN (SELECT ? || substr(path, ?) FROM videos "
                            "WHERE substr(path, 1, ?) = ?)", (b, len(a) + 1, len(a), a))
                con.execute("UPDATE videos SET path = ? || substr(path, ?), rel = ? || substr(rel, ?) "
                            "WHERE substr(path, 1, ?) = ?", (b, len(a) + 1, rb, len(ra) + 1, len(a), a))
                con.execute("UPDATE settings SET value=? WHERE key='hidden_folders'", (json.dumps(sorted(hidden)),))
            set_hidden_cache(hidden)
            now = time.time()
            LIB.touched_dirs = {**{d: t for d, t in LIB.touched_dirs.items() if t > now - 86400}, a: now, b: now}
        log.info("renamed folder %s -> %s", old, new)
        if LIB.scanning:
            LIB.scan_again = True   # it may have missed files in here
    h.send_json({"path": new, "rel": os.path.relpath(new, root), "old_rel": os.path.relpath(old, root)})


@route("POST", r"/api/files/delete")
def r_delete_files(h):
    """Body: {items: [{id, rel}]}. Deletes the files for good and forgets their tags."""
    items = _credentials(h).get("items")
    if not isinstance(items, list) or not items:
        raise ApiError(400, "nothing to delete")
    con = h.db()
    deleted, errors = [], []
    for item in items:
        try:
            row = _file_row(con, item)
            with LIB.files_lock:
                try:
                    os.remove(row["path"])
                except FileNotFoundError:
                    # Could also be a disk that's offline, so keep the entry and its tags.
                    raise ApiError(404, "The file isn't there any more")
                except OSError as e:
                    raise _disk_error(e)
                with con:
                    con.execute("DELETE FROM videos WHERE id=?", (row["id"],))
                    drop_orphan_tags(con)
                LIB.touch(row["path"])
            for p in (thumb_path(row["id"]), sprite_path(row["id"])):
                try:
                    os.remove(p)
                except OSError:
                    pass
            log.info("deleted %s", row["path"])
            deleted.append(row["id"])
        except ApiError as e:
            errors.append({"id": item.get("id") if isinstance(item, dict) else None, "error": e.msg})
    h.send_json({"deleted": deleted, "errors": errors})


# -- API ------------------------------------------------------------------

@route("GET", r"/api/videos")
def r_list(h):
    where, params = build_filter(h.arg("q", ""))
    sort = h.arg("sort", "added")
    try:
        limit = max(1, min(500, int(h.arg("limit", "60"))))
        offset = max(0, int(h.arg("offset", "0")))
        seed = int(h.arg("seed", "7919")) % 4000000000 + 1000003
    except ValueError:
        raise ApiError(400, "bad number")
    if sort == "random":
        order, oparams = "(v.id * ?) % 4294967291, v.id", [seed]
    else:
        order, oparams = SORTS.get(sort, SORTS["added"]), []
    con = h.db()
    total = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {where}", params).fetchone()[0]
    rows = con.execute(f"SELECT {LIST_COLS} FROM videos v WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                       params + oparams + [limit, offset]).fetchall()
    h.send_json({"total": total, "items": [item(r) for r in rows]})


@route("GET", r"/api/videos/(\d+)")
def r_video(h, vid):
    row = h.db().execute(f"SELECT {LIST_COLS}, v.vcodec, v.acodec, v.pix_fmt, v.bitrate, v.root, v.missing, "
                         f"v.last_viewed, v.added FROM videos v WHERE v.id=?", (int(vid),)).fetchone()
    if not row:
        raise ApiError(404, "no such video")
    d = item(row)
    d.update({
        "vcodec": row["vcodec"], "acodec": row["acodec"], "pix_fmt": row["pix_fmt"], "bitrate": row["bitrate"],
        "root": row["root"], "missing": bool(row["missing"]), "last_viewed": row["last_viewed"], "added": row["added"],
        "folder": os.path.dirname(row["rel"]),
        "play": "direct" if direct_playable(row) else "transcode",
        "media": f"/media/{row['id']}/" + urllib.parse.quote(row["name"]),
        "stream": f"/stream/{row['id']}",
    })
    h.send_json(d)


@route("GET", r"/api/thumbs")
def r_thumbs(h):
    ids = [int(x) for x in (h.arg("ids", "") or "").split(",") if x.isdigit()][:500]
    if not ids:
        return h.send_json({"items": []})
    rows = h.db().execute(f"SELECT {LIST_COLS} FROM videos v WHERE v.id IN ({','.join('?' * len(ids))})",
                          ids).fetchall()
    h.send_json({"items": [item(r) for r in rows if r["state"] != 0]})


@route("GET", r"/api/facets")
def r_facets(h):
    h.send_json(facet_counts(h.db(), h.arg("q", "")))


@route("GET", r"/api/random")
def r_random(h):
    where, params = build_filter(h.arg("q", ""))
    exclude = h.arg("exclude")
    if exclude and exclude.isdigit():
        where += " AND v.id != ?"
        params.append(int(exclude))
    con = h.db()
    n = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {where}", params).fetchone()[0]
    if not n:
        raise ApiError(404, "nothing matches")
    import random
    row = con.execute(f"SELECT v.id FROM videos v WHERE {where} LIMIT 1 OFFSET ?",
                      params + [random.randrange(n)]).fetchone()
    h.send_json({"id": row[0]})


@route("POST", r"/api/videos/(\d+)/tags")
def r_add_tags(h, vid):
    vid = h.video_row(vid)["id"]
    tags = parse_tags(h.json_body().get("tags"))
    con = h.db()
    with con:
        for t in tags:
            con.execute("INSERT OR IGNORE INTO video_tags(video_id, tag_id) VALUES(?,?)", (vid, ensure_tag(con, t)))
    h.send_json({"tags": video_tags(con, vid)})


@route("DELETE", r"/api/videos/(\d+)/tags")
def r_remove_tag(h, vid):
    vid = h.video_row(vid)["id"]
    name = norm_tag(h.arg("tag", ""))
    con = h.db()
    with con:
        con.execute("DELETE FROM video_tags WHERE video_id=? AND tag_id=(SELECT id FROM tags WHERE name=?)",
                    (vid, name))
        drop_orphan_tags(con)
    h.send_json({"tags": video_tags(con, vid)})


@route("POST", r"/api/bulk/tags")
def r_bulk(h):
    body = h.json_body()
    ids = [int(i) for i in body.get("ids") or [] if str(i).isdigit()]
    add, remove = parse_tags(body.get("add")), parse_tags(body.get("remove"))
    con = h.db()
    with con:
        for t in add:
            tid = ensure_tag(con, t)
            con.executemany("INSERT OR IGNORE INTO video_tags(video_id, tag_id) "
                            "SELECT id, ? FROM videos WHERE id=?", [(tid, i) for i in ids])
        for t in remove:
            con.executemany("DELETE FROM video_tags WHERE video_id=? AND tag_id=(SELECT id FROM tags WHERE name=?)",
                            [(i, t) for i in ids])
        drop_orphan_tags(con)
    h.send_json({"items": {i: video_tags(con, i) for i in ids}})


@route("POST", r"/api/bulk/watched")
def r_bulk_watched(h):
    body = h.json_body()
    ids = [(int(i),) for i in body.get("ids") or [] if str(i).isdigit()]
    con = h.db()
    with con:
        if body.get("watched"):
            con.executemany("UPDATE videos SET views=max(views,1) WHERE id=?", ids)
        else:
            con.executemany("UPDATE videos SET views=0, last_viewed=NULL WHERE id=?", ids)
    h.send_json({"ok": True})


@route("POST", r"/api/videos/(\d+)/view")
def r_view(h, vid):
    con = h.db()
    with con:
        con.execute("UPDATE videos SET views=views+1, last_viewed=? WHERE id=?", (time.time(), int(vid)))
    h.send_json({"ok": True})


@route("POST", r"/api/videos/(\d+)/thumb")
def r_set_thumb(h, vid):
    row = h.video_row(vid)
    try:
        t = max(0.0, float(h.json_body().get("t", 0)))
    except (TypeError, ValueError):
        raise ApiError(400, "bad time")
    if not grab_frame(row["path"], t, thumb_path(row["id"])):
        raise ApiError(500, "could not extract a frame there")
    v = int(time.time())
    con = h.db()
    with con:
        con.execute("UPDATE videos SET state=1, thumb_v=? WHERE id=?", (v, row["id"]))
    h.send_json({"thumb": f"/thumbs/{row['id']}.jpg?v={v}"})


@route("GET", r"/api/tags")
def r_tags(h):
    con = h.db()
    where, params = build_filter("")
    rows = con.execute(
        "SELECT t.name, COUNT(v.id) AS n FROM tags t JOIN video_tags vt ON vt.tag_id=t.id "
        f"JOIN videos v ON v.id=vt.video_id AND {where} GROUP BY t.id ORDER BY n DESC, t.name", params).fetchall()
    untagged = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {where} AND NOT EXISTS "
                           "(SELECT 1 FROM video_tags vt WHERE vt.video_id=v.id)", params).fetchone()[0]
    h.send_json({"tags": [{"name": r[0], "count": r[1]} for r in rows], "untagged": untagged})


@route("POST", r"/api/tags/rename")
def r_rename_tag(h):
    body = h.json_body()
    old, new = norm_tag(str(body.get("from", ""))), norm_tag(str(body.get("to", "")))
    if not old or not new:
        raise ApiError(400, "Please enter a name")
    con = h.db()
    with con:
        row = con.execute("SELECT id FROM tags WHERE name=?", (old,)).fetchone()
        if not row:
            raise ApiError(404, "no such tag")
        nid = ensure_tag(con, new)
        if nid != row[0]:
            con.execute("INSERT OR IGNORE INTO video_tags(video_id, tag_id) SELECT video_id, ? FROM video_tags "
                        "WHERE tag_id=?", (nid, row[0]))
            con.execute("DELETE FROM tags WHERE id=?", (row[0],))
    h.send_json({"ok": True, "name": new})


@route("POST", r"/api/tags/delete")
def r_delete_tag(h):
    name = norm_tag(str(h.json_body().get("name", "")))
    con = h.db()
    with con:
        con.execute("DELETE FROM tags WHERE name=?", (name,))
    h.send_json({"ok": True})


@route("GET", r"/api/status")
def r_status(h):
    con = h.db()
    r = con.execute("SELECT SUM(missing=0), SUM(missing=0 AND state=0), SUM(missing=0 AND state=2), "
                    "SUM(missing=1) FROM videos").fetchone()
    where, params = build_filter("")
    vis = con.execute(f"SELECT COUNT(*), SUM(v.size), SUM(v.duration) FROM videos v WHERE {where}", params).fetchone()
    h.send_json({
        "version": __version__, "videos": vis[0] or 0, "hidden": (r[0] or 0) - (vis[0] or 0),
        "hidden_folders": len(hidden_folders()), "pending": r[1] or 0, "failed": r[2] or 0,
        "missing": r[3] or 0, "bytes": vis[1] or 0, "seconds": vis[2] or 0,
        "scanning": LIB.scanning, "last_scan": LIB.last_scan, "last_scan_secs": LIB.last_scan_secs,
        "roots": CFG.roots,
    })


@route("GET", r"/api/folders")
def r_folders(h):
    """Every folder that contains videos (directly or below), as a flat list in tree order."""
    hidden = set(hidden_folders())
    counts, direct = {}, {}
    for root, rel in h.db().execute("SELECT root, rel FROM videos WHERE missing=0"):
        d = os.path.dirname(os.path.join(root, rel))
        direct[d] = direct.get(d, 0) + 1
        while True:
            counts[d] = counts.get(d, 0) + 1
            if d == root or len(d) <= len(root):
                break
            d = os.path.dirname(d)
    for r in CFG.roots:
        counts.setdefault(r, 0)
    root_of = {}
    for p in counts:
        root_of[p] = max((r for r in CFG.roots if p == r or p.startswith(r.rstrip(os.sep) + os.sep)),
                         key=len, default=None)
    out = []
    for p in sorted(counts, key=lambda x: [c.lower() for c in x.split(os.sep)]):
        root = root_of[p]
        if root is None:   # from a folder that was just removed from the configuration
            continue
        skip_root = root in CFG.mount_parents and not direct.get(root) and root not in hidden
        if p == root and skip_root:
            continue
        rel = os.path.relpath(p, root)
        rel = "" if rel == "." else rel
        anc = p
        under_hidden = False
        while anc != root and len(anc) > len(root):
            anc = os.path.dirname(anc)
            if anc in hidden:
                under_hidden = True
                break
        out.append({
            "path": p, "root": root, "rel": rel,
            "name": os.path.basename(p) if rel else (os.path.basename(root.rstrip(os.sep)) or root),
            "depth": (rel.count(os.sep) + 1 if rel else 0) - (1 if skip_root else 0),
            "count": counts[p], "direct": direct.get(p, 0),
            "hidden": p in hidden, "parent_hidden": under_hidden,
            "fixed": p in CFG.roots or p in CFG.mounts,   # named in the configuration
        })
    h.send_json({"folders": out, "roots": CFG.roots, "hidden": sorted(hidden)})


@route("POST", r"/api/folders/hidden")
def r_set_hidden(h):
    """Body: {"hidden": [paths]} replaces the list, or {"path": p, "hidden": bool} toggles one."""
    body = h.json_body()
    current = set(hidden_folders())
    if isinstance(body.get("hidden"), list):
        current = set(body["hidden"])
    elif isinstance(body.get("path"), str):
        p = os.path.normpath(body["path"])
        current.add(p) if body.get("hidden") else current.discard(p)
    else:
        raise ApiError(400, "need 'hidden' list or 'path'")
    clean = set()
    for p in current:
        if not isinstance(p, str):
            continue
        p = os.path.normpath(p)
        if any(p == r or p.startswith(r.rstrip(os.sep) + os.sep) for r in CFG.roots):
            clean.add(p)
    con = h.db()
    with con:
        con.execute("INSERT INTO settings(key, value) VALUES('hidden_folders', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (json.dumps(sorted(clean)),))
    set_hidden_cache(clean)
    h.send_json({"hidden": hidden_folders()})


@route("POST", r"/api/rescan")
def r_rescan(h):
    h.send_json({"started": LIB.rescan_async()})


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------

def main(argv=None):
    env = os.environ.get
    p = argparse.ArgumentParser(description="VidShelf - browse, tag and play a folder of videos in your browser.")
    p.add_argument("--media", "-m", action="append",
                   help="Folder with videos (repeatable). Env: VIDSHELF_MEDIA (separate several with ':')")
    p.add_argument("--data", "-d", default=env("VIDSHELF_DATA", "./vidshelf-data"),
                   help="Where the database and thumbnails go (default ./vidshelf-data)")
    p.add_argument("--host", default=env("VIDSHELF_HOST", "0.0.0.0"))
    p.add_argument("--port", "-p", type=int, default=int(env("VIDSHELF_PORT", "8642")))
    p.add_argument("--password", default=env("VIDSHELF_PASSWORD", ""),
                   help="Set the login password here instead of in the browser. Env: VIDSHELF_PASSWORD")
    p.add_argument("--user", default=env("VIDSHELF_USER", ""),
                   help="Username that goes with --password (default admin). Env: VIDSHELF_USER")
    p.add_argument("--no-login", action="store_true", default=env("VIDSHELF_NO_LOGIN") == "1",
                   help="Turn the login off, e.g. when a reverse proxy handles it. Env: VIDSHELF_NO_LOGIN=1")
    p.add_argument("--reset-login", action="store_true",
                   help="Forget the stored username and password, sign out all devices, then exit")
    p.add_argument("--workers", type=int, default=int(env("VIDSHELF_WORKERS", "2")),
                   help="Parallel thumbnail jobs (default 2)")
    p.add_argument("--rescan-minutes", type=float, default=float(env("VIDSHELF_RESCAN_MINUTES", "30")),
                   help="Rescan interval, 0 = only at startup / on demand (default 30)")
    p.add_argument("--no-sprites", action="store_true", default=env("VIDSHELF_NO_SPRITES") == "1",
                   help="Skip hover-preview strips (faster first scan)")
    p.add_argument("--follow-symlinks", action="store_true", default=env("VIDSHELF_FOLLOW_SYMLINKS") == "1")
    p.add_argument("--ffmpeg", default=env("VIDSHELF_FFMPEG", "ffmpeg"))
    p.add_argument("--ffprobe", default=env("VIDSHELF_FFPROBE", "ffprobe"))
    p.add_argument("--preset", default=env("VIDSHELF_PRESET", "veryfast"), help="x264 preset for transcoding")
    p.add_argument("--crf", type=int, default=int(env("VIDSHELF_CRF", "23")), help="x264 CRF for transcoding")
    p.add_argument("--max-dim", type=int, default=int(env("VIDSHELF_MAX_DIM", "1920")),
                   help="Downscale transcodes so the long side is at most this (default 1920)")
    p.add_argument("--verbose", "-v", action="store_true")
    a = p.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

    CFG.data = os.path.abspath(os.path.expanduser(a.data))
    CFG.db_path = os.path.join(CFG.data, "vidshelf.db")
    if a.reset_login:
        if not os.path.isfile(CFG.db_path):
            p.error(f"no VidShelf database in {CFG.data} (check --data)")
        init_db()
        con = connect()
        with con:
            con.execute("DELETE FROM settings WHERE key='login'")
            con.execute("DELETE FROM sessions")
        con.close()
        if a.password:
            print("Login reset. VIDSHELF_PASSWORD is set, so restart VidShelf to apply it.")
        else:
            print("Login reset. Open VidShelf in your browser now to create a new account.")
        return 0

    media = a.media or [x for x in (env("VIDSHELF_MEDIA") or "").split(":") if x]
    if not media:
        p.error("give at least one --media folder (or set VIDSHELF_MEDIA)")
    roots = []
    for m in media:
        r = os.path.abspath(os.path.expanduser(m))
        if not os.path.isdir(r):
            p.error(f"not a folder: {m}")
        roots.append(r)
    for tool in (a.ffmpeg, a.ffprobe):
        if not shutil.which(tool):
            p.error(f"'{tool}' not found - install ffmpeg (e.g. apt install ffmpeg)")

    CFG.roots = roots
    CFG.mount_parents = find_mount_parents()
    for m in sorted(x for v in CFG.mount_parents.values() for x in v):
        log.info("mounted folder: %s", m)
    CFG.no_login, CFG.managed_login = a.no_login, bool(a.password)
    CFG.workers, CFG.rescan_minutes = a.workers, a.rescan_minutes
    CFG.sprites, CFG.follow_symlinks = not a.no_sprites, a.follow_symlinks
    CFG.ffmpeg, CFG.ffprobe = a.ffmpeg, a.ffprobe
    CFG.preset, CFG.crf, CFG.max_dim = a.preset, a.crf, a.max_dim

    os.makedirs(CFG.data, exist_ok=True)
    init_db()
    con = connect()
    login = get_login(con)
    if a.password:
        user = a.user.strip() or "admin"
        if not login or not check_login(login, user, a.password):
            replace_login(con, user, a.password)
        log.info("login user is '%s' (password from the configuration)", user)
    elif not login and not CFG.no_login:
        log.warning("no account yet: open VidShelf in your browser and create one before anyone else does")
    con.close()
    LIB.start()

    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    log.info("VidShelf %s serving %s on http://%s:%d/%s", __version__, ", ".join(roots),
             a.host if a.host not in ("0.0.0.0", "::") else "localhost", a.port,
             "  (login is OFF)" if CFG.no_login else "")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    sys.exit(main())
