import os
import re
import json
import glob
import time
import uuid
import shutil
import tempfile
import threading
import subprocess
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Optional, Dict, Any, List
from urllib.parse import quote, urlparse, parse_qs

from fastapi import FastAPI, HTTPException, Query, BackgroundTasks, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel
import yt_dlp

app = FastAPI(title="DropLink YouTube Lab Worker")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

WORKER_SECRET = os.environ.get("WORKER_SECRET", "")
YOUTUBE_COOKIES = os.environ.get("YOUTUBE_COOKIES", "")
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# In-memory mux jobs store (cleaned up after file delivery or 15 min TTL)
MUX_JOBS: Dict[str, Dict[str, Any]] = {}
JOBS_LOCK = threading.Lock()
INFO_CACHE: Dict[str, Dict[str, Any]] = {}
INFO_CACHE_TTL = 300  # 5 minutes

YTDLP_CLIENT_PROFILES: List[Optional[List[str]]] = [
    None,
    ["mweb", "web", "tv"],
    ["android_vr", "ios", "web_embedded"],
]


class MuxStartRequest(BaseModel):
    video_url: str = ""
    audio_url: str = ""
    video_id: Optional[str] = None
    target_height: int = 720
    title: str = "youtube_video"
    audio_is_mp4: bool = True


class AudioStartRequest(BaseModel):
    audio_url: str = ""
    video_id: Optional[str] = None
    title: str = "youtube_audio"
    bitrate_kbps: int = 320
    duration_seconds: int = 0
    target_ext: str = "mp3"


def verify_secret(secret_header: Optional[str]):
    if WORKER_SECRET and secret_header != WORKER_SECRET:
        raise HTTPException(status_code=401, detail="Unauthorized worker secret")


def sanitize_filename(name: str, ext: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", name or "youtube_media")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()[:100] or "youtube_media"
    return f"{cleaned}.{ext}"


def is_allowed_stream_url(raw_url: str) -> bool:
    try:
        parsed = urlparse(raw_url)
        host = (parsed.hostname or "").lower()
        return parsed.scheme in ("http", "https") and (
            host.endswith(".googlevideo.com")
            or host == "googlevideo.com"
            or "piped" in host
            or "invidious" in host
        )
    except Exception:
        return False


def format_bytes(size: Optional[int]) -> str:
    if not size or size <= 0:
        return "Estimasi dinamis"
    units = ["B", "KB", "MB", "GB"]
    idx = 0
    val = float(size)
    while val >= 1024 and idx < len(units) - 1:
        val /= 1024
        idx += 1
    return f"{val:.1f} {units[idx]}"


def format_duration(seconds: Optional[int]) -> str:
    if not seconds or seconds <= 0:
        return "0:00"
    hrs = seconds // 3600
    mins = (seconds % 3600) // 60
    secs = seconds % 60
    if hrs > 0:
        return f"{hrs}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def cleanup_dir(path: str):
    shutil.rmtree(path, ignore_errors=True)


def cleanup_expired_jobs():
    now = time.time()
    to_delete = []
    with JOBS_LOCK:
        for jid, job in MUX_JOBS.items():
            if now - job.get("created_at", now) > 900:
                to_delete.append((jid, job.get("tmp_dir")))
        for jid, _ in to_delete:
            MUX_JOBS.pop(jid, None)
    for _, tdir in to_delete:
        if tdir:
            cleanup_dir(tdir)


def get_content_length(url: str) -> Optional[int]:
    try:
        qs = parse_qs(urlparse(url).query)
        if "clen" in qs and qs["clen"]:
            val = int(qs["clen"][0])
            if val > 0:
                return val
    except Exception:
        pass
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": BROWSER_UA, "Range": "bytes=0-0"}
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            cr = resp.headers.get("Content-Range", "")
            if "/" in cr:
                total = int(cr.split("/")[-1])
                if total > 0:
                    return total
            cl = resp.headers.get("Content-Length")
            if cl and int(cl) > 1:
                return int(cl)
    except Exception:
        pass
    return None


def download_chunk(url: str, start: int, end: int) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": BROWSER_UA,
            "Range": f"bytes={start}-{end}",
        },
    )
    with urllib.request.urlopen(req, timeout=40) as resp:
        return resp.read()


def download_to_file(url: str, dest_path: str, on_bytes=None):
    total_size = get_content_length(url)
    if total_size and total_size > 1024 * 1024:
        chunk_size = 4 * 1024 * 1024
        ranges = []
        pos = 0
        while pos < total_size:
            end = min(pos + chunk_size - 1, total_size - 1)
            ranges.append((pos, end))
            pos = end + 1

        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(download_chunk, url, s, e) for s, e in ranges]
            with open(dest_path, "wb") as out:
                for fut in futures:
                    chunk_bytes = fut.result()
                    out.write(chunk_bytes)
                    if on_bytes:
                        on_bytes(len(chunk_bytes))
        return

    req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest_path, "wb") as out:
        while True:
            buf = resp.read(1024 * 256)
            if not buf:
                break
            out.write(buf)
            if on_bytes:
                on_bytes(len(buf))


def is_pot_server_alive() -> bool:
    try:
        req = urllib.request.Request("http://127.0.0.1:4416/ping")
        with urllib.request.urlopen(req, timeout=2) as resp:
            return resp.status == 200
    except Exception:
        return False


def extract_yt_id(raw: str) -> Optional[str]:
    if not raw:
        return None
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", raw.strip()):
        return raw.strip()
    m = re.search(r"(?:v=|youtu\.be/|/shorts/|/embed/)([A-Za-z0-9_-]{11})", raw)
    return m.group(1) if m else None


def test_stream_url_ok(url: str) -> bool:
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": BROWSER_UA, "Range": "bytes=0-127"}
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status in (200, 206)
    except Exception:
        return False


def fetch_working_stream_urls_from_mirrors(
    video_id: str,
    target_height: int = 720,
) -> Dict[str, Any]:
    candidates = [
        "https://yt.chocolatemoo53.com",
        "https://inv.nadeko.net",
        "https://invidious.nerdvpn.de",
        "https://invidious.privacyredirect.com",
    ]
    try:
        req = urllib.request.Request(
            "https://api.invidious.io/instances.json?sort_by=health",
            headers={"User-Agent": BROWSER_UA},
        )
        with urllib.request.urlopen(req, timeout=4) as resp:
            inst_list = json.loads(resp.read().decode("utf-8"))
            if isinstance(inst_list, list):
                for entry in inst_list:
                    if isinstance(entry, list) and len(entry) >= 2 and isinstance(entry[1], dict):
                        if entry[1].get("type") == "https" and entry[1].get("api"):
                            u = f"https://{entry[0]}"
                            if u not in candidates:
                                candidates.append(u)
                    if len(candidates) >= 10:
                        break
    except Exception:
        pass

    result: Dict[str, Any] = {}
    for base in candidates:
        try:
            req = urllib.request.Request(
                f"{base}/api/v1/videos/{video_id}",
                headers={"User-Agent": BROWSER_UA},
            )
            with urllib.request.urlopen(req, timeout=6) as resp:
                if resp.status != 200:
                    continue
                data = json.loads(resp.read().decode("utf-8"))
            adaptive = data.get("adaptiveFormats") or []
            audios = [
                f for f in adaptive
                if str(f.get("type", "")).startswith("audio/") and f.get("url")
            ]
            audios.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=True)
            for af in audios[:3]:
                for test_url in [
                    af["url"],
                    f"{base}/latest_version?id={video_id}&itag={af.get('itag')}&local=true",
                ]:
                    if test_stream_url_ok(test_url):
                        result["audio_url"] = test_url
                        result["audio_is_mp4"] = "webm" not in str(af.get("type", "")).lower()
                        break
                if "audio_url" in result:
                    break

            videos = [
                f for f in adaptive
                if str(f.get("type", "")).startswith("video/mp4") and f.get("url")
            ]
            videos.sort(
                key=lambda f: int(re.search(r"(\d+)", str(f.get("qualityLabel") or "0")).group(1)),
                reverse=True,
            )
            chosen_vid = next(
                (v for v in videos if int(re.search(r"(\d+)", str(v.get("qualityLabel") or "0")).group(1)) <= target_height),
                videos[-1] if videos else None,
            )
            if chosen_vid:
                for test_url in [
                    chosen_vid["url"],
                    f"{base}/latest_version?id={video_id}&itag={chosen_vid.get('itag')}&local=true",
                ]:
                    if test_stream_url_ok(test_url):
                        result["video_url"] = test_url
                        break
            if "audio_url" in result:
                return result
        except Exception:
            continue
    return result


def get_base_ydl_opts(
    tmp_dir: Optional[str] = None,
    client_profile: Optional[List[str]] = None,
) -> dict:
    opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 25,
        "retries": 2,
    }
    yt_args: Dict[str, Any] = {}
    if client_profile:
        yt_args["player_client"] = client_profile
    opts["extractor_args"] = {
        "youtubepot-bgutilhttp": {"base_url": ["http://127.0.0.1:4416"]},
    }
    if yt_args:
        opts["extractor_args"]["youtube"] = yt_args

    if YOUTUBE_COOKIES and tmp_dir:
        cookie_path = os.path.join(tmp_dir, "cookies.txt")
        with open(cookie_path, "w", encoding="utf-8") as cf:
            cf.write(YOUTUBE_COOKIES)
        opts["cookiefile"] = cookie_path
    return opts


def download_via_ytdlp_profiles(
    job_id: str,
    video_id: str,
    tmp_dir: str,
    fmt_spec: str,
    out_prefix: str,
    progress_start: int,
    progress_span: int,
    merge_mp4: bool = False,
) -> str:
    yt_url = f"https://www.youtube.com/watch?v={video_id}"
    last_err = "yt-dlp gagal mengekstrak stream."

    def hook(d: Dict[str, Any]):
        if d.get("status") == "downloading":
            downloaded = int(d.get("downloaded_bytes") or 0)
            total = int(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
            with JOBS_LOCK:
                if job_id in MUX_JOBS:
                    MUX_JOBS[job_id]["downloaded_bytes"] = downloaded
                    if total > 0:
                        MUX_JOBS[job_id]["total_bytes"] = total
                        pct = min(
                            progress_start + progress_span,
                            progress_start + int((downloaded / total) * progress_span),
                        )
                        MUX_JOBS[job_id]["progress"] = pct

    for idx, profile in enumerate(YTDLP_CLIENT_PROFILES):
        outtmpl = f"{out_prefix}_{idx}.%(ext)s" if not merge_mp4 else f"{out_prefix}.mp4"
        opts: Dict[str, Any] = {
            **get_base_ydl_opts(tmp_dir, profile),
            "format": fmt_spec,
            "outtmpl": outtmpl,
            "progress_hooks": [hook],
            "overwrites": True,
        }
        if merge_mp4:
            opts["merge_output_format"] = "mp4"

        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([yt_url])
            if merge_mp4 and os.path.exists(f"{out_prefix}.mp4") and os.path.getsize(f"{out_prefix}.mp4") > 0:
                return f"{out_prefix}.mp4"
            matches = [
                p for p in glob.glob(f"{out_prefix}_{idx}.*")
                if not p.endswith(".part") and os.path.getsize(p) > 0
            ]
            if matches:
                return matches[0]
        except Exception as e:
            last_err = str(e)
            continue

    raise RuntimeError(last_err)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "ffmpeg": bool(shutil.which("ffmpeg")),
        "deno": bool(shutil.which("deno")),
        "pot_server": is_pot_server_alive(),
        "yt_dlp_version": getattr(yt_dlp.version, "__version__", "unknown"),
    }


@app.get("/info")
def get_info(
    url: str = Query(..., description="YouTube URL"),
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret)
    vid = extract_yt_id(url)
    now = time.time()
    if vid and vid in INFO_CACHE:
        cached = INFO_CACHE[vid]
        if now - cached["ts"] < INFO_CACHE_TTL:
            return cached["data"]

    tmp_dir = tempfile.mkdtemp(prefix="droplink_info_")
    info = None
    last_err = ""

    try:
        for profile in YTDLP_CLIENT_PROFILES:
            try:
                ydl_opts = {
                    **get_base_ydl_opts(tmp_dir, profile),
                    "skip_download": True,
                }
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=False)
                if info:
                    break
            except Exception as e:
                last_err = str(e)
                continue
        if not info:
            raise RuntimeError(last_err or "yt-dlp failed")
    except Exception as e:
        cleanup_dir(tmp_dir)
        raise HTTPException(status_code=500, detail=f"yt-dlp info error: {str(e)}")
    finally:
        cleanup_dir(tmp_dir)

    video_id = info.get("id", "")
    title = info.get("title", "Video YouTube")
    author = info.get("uploader") or info.get("channel") or "YouTube Channel"
    duration = int(info.get("duration") or 0)
    thumbnail = info.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"

    formats = info.get("formats") or []
    videos_by_height: Dict[int, Dict[str, Any]] = {}
    audios_seen: Dict[str, Dict[str, Any]] = {}
    best_audio_size = 0

    for f in formats:
        f_url = f.get("url") or ""
        if not f_url:
            continue
        acodec = f.get("acodec")
        vcodec = f.get("vcodec")
        sz = int(f.get("filesize") or f.get("filesize_approx") or 0)

        if acodec and acodec != "none" and (not vcodec or vcodec == "none"):
            if sz > best_audio_size:
                best_audio_size = sz
            abr = int(round(float(f.get("abr") or f.get("tbr") or 128)))
            raw_ext = str(f.get("ext") or "m4a").lower()
            container = "m4a" if raw_ext in ("m4a", "mp4", "aac") else "webm"
            key = f"{abr}kbps_{container}"
            if key not in audios_seen or sz > int(audios_seen[key].get("contentLength") or 0):
                audios_seen[key] = {
                    "id": f"worker_a_{f.get('format_id') or key}",
                    "type": "audio",
                    "qualityLabel": f"{abr} kbps",
                    "bitrate": abr,
                    "container": container,
                    "hasAudio": True,
                    "hasVideo": False,
                    "contentLength": sz if sz > 0 else None,
                    "sizeFormatted": format_bytes(sz),
                    "directUrl": f_url,
                    "source": "railway-worker",
                    "deliveryMode": "server-proxy",
                }
        elif vcodec and vcodec != "none" and f.get("height"):
            h = int(f.get("height"))
            if h < 144:
                continue
            has_aud = bool(acodec and acodec != "none")
            ext = str(f.get("ext") or "mp4").lower()
            container = "webm" if ext == "webm" else "mp4"
            existing = videos_by_height.get(h)
            prefer_new = (
                not existing
                or (container == "mp4" and existing["container"] != "mp4")
                or (container == existing["container"] and has_aud and not existing["hasAudio"])
                or (container == existing["container"] and sz > int(existing.get("_raw_sz") or 0))
            )
            if prefer_new:
                est_size = sz + best_audio_size if (sz and not has_aud) else sz
                videos_by_height[h] = {
                    "id": f"worker_v_{h}p",
                    "type": "video",
                    "qualityLabel": f"{h}p",
                    "height": h,
                    "container": container,
                    "hasAudio": has_aud,
                    "hasVideo": True,
                    "contentLength": est_size if est_size > 0 else None,
                    "sizeFormatted": format_bytes(est_size),
                    "directUrl": f_url,
                    "source": "railway-worker",
                    "deliveryMode": "server-proxy",
                    "_raw_sz": sz,
                }

    video_formats = []
    for h in sorted(videos_by_height.keys(), reverse=True):
        entry = {k: v for k, v in videos_by_height[h].items() if not k.startswith("_")}
        if not entry["hasAudio"] and entry["contentLength"] is None and best_audio_size > 0:
            entry["sizeFormatted"] = format_bytes(best_audio_size)
        video_formats.append(entry)

    audio_formats = sorted(
        audios_seen.values(),
        key=lambda a: int(a.get("bitrate") or 0),
        reverse=True,
    )

    payload = {
        "videoId": video_id,
        "title": title,
        "author": author,
        "durationSeconds": duration,
        "durationFormatted": format_duration(duration),
        "thumbnailUrl": thumbnail,
        "videoFormats": video_formats,
        "audioFormats": audio_formats,
        "engineUsed": "railway-worker",
    }
    if video_id:
        INFO_CACHE[video_id] = {"ts": time.time(), "data": payload}
    return payload


def run_mux_job(
    job_id: str,
    video_url: str,
    audio_url: str,
    video_id: Optional[str],
    target_height: int,
    title: str,
    audio_is_mp4: bool,
):
    tmp_dir = tempfile.mkdtemp(prefix="droplink_mux_")
    vid_file = os.path.join(tmp_dir, "video.bin")
    aud_file = os.path.join(tmp_dir, "audio.bin")
    out_file = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.mp4")

    with JOBS_LOCK:
        MUX_JOBS[job_id]["tmp_dir"] = tmp_dir
        MUX_JOBS[job_id]["phase"] = "Menghitung ukuran stream..."
        MUX_JOBS[job_id]["progress"] = 3

    try:
        direct_ok = False
        if video_url and audio_url:
            try:
                v_len = get_content_length(video_url) or 0
                a_len = get_content_length(audio_url) or 0
                total_bytes = v_len + a_len
                dl_lock = threading.Lock()
                dl_state = {"bytes": 0}

                with JOBS_LOCK:
                    MUX_JOBS[job_id]["total_bytes"] = total_bytes
                    MUX_JOBS[job_id]["phase"] = "Mengunduh video & suara dari YouTube..."
                    MUX_JOBS[job_id]["progress"] = 5

                def on_bytes(n: int):
                    with dl_lock:
                        dl_state["bytes"] += n
                        cur = dl_state["bytes"]
                    with JOBS_LOCK:
                        if job_id in MUX_JOBS:
                            MUX_JOBS[job_id]["downloaded_bytes"] = cur
                            if total_bytes > 0:
                                pct = min(75, 5 + int((cur / total_bytes) * 70))
                                MUX_JOBS[job_id]["progress"] = pct

                with ThreadPoolExecutor(max_workers=2) as pool:
                    f_vid = pool.submit(download_to_file, video_url, vid_file, on_bytes)
                    f_aud = pool.submit(download_to_file, audio_url, aud_file, on_bytes)
                    f_vid.result()
                    f_aud.result()
                direct_ok = True
            except Exception as direct_err:
                if not video_id:
                    raise direct_err
                with JOBS_LOCK:
                    if job_id in MUX_JOBS:
                        MUX_JOBS[job_id]["progress"] = 10
                        MUX_JOBS[job_id]["phase"] = "Stream dibatasi (403) — mengambil via jalur anti-blokir..."

        if not direct_ok:
            if not video_id:
                raise RuntimeError("Stream tidak tersedia dan ID video kosong.")
            fmt_spec = (
                f"bestvideo[height<={target_height}][ext=mp4]+bestaudio[ext=m4a]/"
                f"bestvideo[height<={target_height}]+bestaudio/"
                f"best[height<={target_height}]/best"
            )
            try:
                downloaded_mp4 = download_via_ytdlp_profiles(
                    job_id,
                    video_id,
                    tmp_dir,
                    fmt_spec,
                    os.path.join(tmp_dir, "ytdl_merged"),
                    12,
                    82,
                    merge_mp4=True,
                )
                shutil.move(downloaded_mp4, out_file)
                final_size = os.path.getsize(out_file)
                with JOBS_LOCK:
                    if job_id in MUX_JOBS:
                        MUX_JOBS[job_id]["status"] = "ready"
                        MUX_JOBS[job_id]["progress"] = 100
                        MUX_JOBS[job_id]["phase"] = "Siap dikirim ke browser!"
                        MUX_JOBS[job_id]["out_file"] = out_file
                        MUX_JOBS[job_id]["out_ext"] = "mp4"
                        MUX_JOBS[job_id]["media_type"] = "video/mp4"
                        MUX_JOBS[job_id]["final_size"] = final_size
                return
            except Exception as ytdl_err:
                mirrors = fetch_working_stream_urls_from_mirrors(video_id, target_height)
                if "video_url" not in mirrors or "audio_url" not in mirrors:
                    raise RuntimeError(f"Jalur cadangan gagal memulihkan stream 403: {ytdl_err}")
                audio_is_mp4 = bool(mirrors.get("audio_is_mp4", True))
                with ThreadPoolExecutor(max_workers=2) as pool:
                    f_vid = pool.submit(download_to_file, mirrors["video_url"], vid_file, None)
                    f_aud = pool.submit(download_to_file, mirrors["audio_url"], aud_file, None)
                    f_vid.result()
                    f_aud.result()

        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["progress"] = 80
                MUX_JOBS[job_id]["phase"] = "Menggabungkan video + suara (ffmpeg)..."

        audio_codec_args = ["-c:a", "copy"] if audio_is_mp4 else ["-c:a", "aac", "-b:a", "192k"]
        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            vid_file,
            "-i",
            aud_file,
            "-c:v",
            "copy",
            *audio_codec_args,
            "-shortest",
            "-movflags",
            "+faststart",
            out_file,
        ]

        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
        if proc.returncode != 0 or not os.path.exists(out_file) or os.path.getsize(out_file) == 0:
            raise RuntimeError(
                f"ffmpeg mux failed: {proc.stderr[-400:] if proc.stderr else 'unknown error'}"
            )

        final_size = os.path.getsize(out_file)
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "ready"
                MUX_JOBS[job_id]["progress"] = 100
                MUX_JOBS[job_id]["phase"] = "Siap dikirim ke browser!"
                MUX_JOBS[job_id]["out_file"] = out_file
                MUX_JOBS[job_id]["out_ext"] = "mp4"
                MUX_JOBS[job_id]["media_type"] = "video/mp4"
                MUX_JOBS[job_id]["final_size"] = final_size
    except Exception as e:
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "error"
                MUX_JOBS[job_id]["error"] = str(e)
                MUX_JOBS[job_id]["phase"] = "Gagal menggabungkan video"
        cleanup_dir(tmp_dir)


def run_audio_job(
    job_id: str,
    audio_url: str,
    video_id: Optional[str],
    title: str,
    bitrate_kbps: int,
    duration_seconds: int,
    target_ext: str = "mp3",
):
    tmp_dir = tempfile.mkdtemp(prefix="droplink_aud_")
    aud_file = os.path.join(tmp_dir, "audio_src.bin")
    safe_ext = target_ext.lower() if target_ext.lower() in ("mp3", "m4a", "webm") else "mp3"
    out_file = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.{safe_ext}")
    safe_bitrate = bitrate_kbps if bitrate_kbps in (128, 192, 320) else 320
    clean_meta_title = re.sub(r"[\r\n\x00]+", " ", title or "YouTube Audio").strip()[:120]

    with JOBS_LOCK:
        MUX_JOBS[job_id]["tmp_dir"] = tmp_dir
        MUX_JOBS[job_id]["phase"] = "Menghitung ukuran stream audio..."
        MUX_JOBS[job_id]["progress"] = 3

    try:
        downloaded_path = None
        if audio_url:
            try:
                total_bytes = get_content_length(audio_url) or 0
                dl_state = {"bytes": 0}
                dl_lock = threading.Lock()

                with JOBS_LOCK:
                    MUX_JOBS[job_id]["total_bytes"] = total_bytes
                    MUX_JOBS[job_id]["phase"] = "Mengunduh stream audio dari YouTube..."
                    MUX_JOBS[job_id]["progress"] = 5

                def on_bytes(n: int):
                    with dl_lock:
                        dl_state["bytes"] += n
                        cur = dl_state["bytes"]
                    with JOBS_LOCK:
                        if job_id in MUX_JOBS:
                            MUX_JOBS[job_id]["downloaded_bytes"] = cur
                            if total_bytes > 0:
                                pct = min(60, 5 + int((cur / total_bytes) * 55))
                                MUX_JOBS[job_id]["progress"] = pct

                download_to_file(audio_url, aud_file, on_bytes)
                downloaded_path = aud_file
            except Exception as direct_err:
                if not video_id:
                    raise direct_err
                with JOBS_LOCK:
                    if job_id in MUX_JOBS:
                        MUX_JOBS[job_id]["progress"] = 10
                        MUX_JOBS[job_id]["phase"] = "Stream dibatasi (403) — mengambil audio via jalur anti-blokir..."

        if not downloaded_path:
            if not video_id:
                raise RuntimeError("URL audio dibatasi dan ID video tidak tersedia.")
            try:
                downloaded_path = download_via_ytdlp_profiles(
                    job_id,
                    video_id,
                    tmp_dir,
                    "bestaudio/best",
                    os.path.join(tmp_dir, "ytdl_aud"),
                    12,
                    48,
                    merge_mp4=False,
                )
            except Exception as ytdl_err:
                mirrors = fetch_working_stream_urls_from_mirrors(video_id)
                if "audio_url" not in mirrors:
                    raise RuntimeError(f"Semua jalur anti-blokir gagal mengatasi 403: {ytdl_err}")
                download_to_file(mirrors["audio_url"], aud_file, None)
                downloaded_path = aud_file

        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["progress"] = 65
                MUX_JOBS[job_id]["phase"] = (
                    f"Mengonversi audio ke MP3 {safe_bitrate} kbps..."
                    if safe_ext == "mp3"
                    else f"Menyiapkan file audio {safe_ext.upper()}..."
                )

        if safe_ext == "mp3":
            codec_args = ["-c:a", "libmp3lame", "-b:a", f"{safe_bitrate}k", "-id3v2_version", "3", "-metadata", f"title={clean_meta_title}"]
            media_type = "audio/mpeg"
        elif safe_ext == "m4a":
            codec_args = ["-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"]
            media_type = "audio/mp4"
        else:
            codec_args = ["-c:a", "libopus", "-b:a", "160k"]
            media_type = "audio/webm"

        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            downloaded_path,
            "-vn",
            *codec_args,
            "-progress",
            "pipe:1",
            "-nostats",
            out_file,
        ]

        total_us = duration_seconds * 1_000_000 if duration_seconds > 0 else 0
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )

        if proc.stdout:
            for line in proc.stdout:
                line = line.strip()
                if total_us > 0 and line.startswith("out_time_us="):
                    try:
                        out_us = int(line.split("=", 1)[1])
                        ratio = min(1.0, max(0.0, out_us / total_us))
                        pct = min(98, 65 + int(ratio * 33))
                        with JOBS_LOCK:
                            if job_id in MUX_JOBS:
                                MUX_JOBS[job_id]["progress"] = pct
                    except ValueError:
                        pass

        proc.wait(timeout=240)
        stderr_tail = proc.stderr.read()[-400:] if proc.stderr else ""
        if proc.returncode != 0 or not os.path.exists(out_file) or os.path.getsize(out_file) == 0:
            raise RuntimeError(f"ffmpeg encode failed: {stderr_tail or 'unknown error'}")

        final_size = os.path.getsize(out_file)
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "ready"
                MUX_JOBS[job_id]["progress"] = 100
                MUX_JOBS[job_id]["phase"] = f"{safe_ext.upper()} siap dikirim ke browser!"
                MUX_JOBS[job_id]["out_file"] = out_file
                MUX_JOBS[job_id]["out_ext"] = safe_ext
                MUX_JOBS[job_id]["media_type"] = media_type
                MUX_JOBS[job_id]["final_size"] = final_size
    except Exception as e:
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "error"
                MUX_JOBS[job_id]["error"] = str(e)
                MUX_JOBS[job_id]["phase"] = f"Gagal memproses {safe_ext.upper()}"
        cleanup_dir(tmp_dir)


@app.post("/audio-start")
def start_audio_job(
    body: AudioStartRequest,
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret)
    cleanup_expired_jobs()

    has_valid_url = bool(body.audio_url) and is_allowed_stream_url(body.audio_url)
    has_vid = bool(extract_yt_id(body.video_id or ""))
    if not has_valid_url and not has_vid:
        raise HTTPException(status_code=400, detail="Audio stream URL atau video_id tidak valid.")

    safe_ext = body.target_ext.lower() if body.target_ext.lower() in ("mp3", "m4a", "webm") else "mp3"
    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        MUX_JOBS[job_id] = {
            "job_id": job_id,
            "status": "processing",
            "progress": 1,
            "phase": f"Memulai pemrosesan {safe_ext.upper()}...",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "final_size": 0,
            "title": body.title,
            "out_ext": safe_ext,
            "media_type": "audio/mpeg" if safe_ext == "mp3" else f"audio/{safe_ext}",
            "created_at": time.time(),
            "error": None,
        }

    t = threading.Thread(
        target=run_audio_job,
        args=(
            job_id,
            body.audio_url if has_valid_url else "",
            extract_yt_id(body.video_id or ""),
            body.title,
            body.bitrate_kbps,
            body.duration_seconds,
            safe_ext,
        ),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id}


@app.post("/mux-start")
def start_mux_job(
    body: MuxStartRequest,
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret)
    cleanup_expired_jobs()

    has_urls = (
        bool(body.video_url)
        and bool(body.audio_url)
        and is_allowed_stream_url(body.video_url)
        and is_allowed_stream_url(body.audio_url)
    )
    has_vid = bool(extract_yt_id(body.video_id or ""))
    if not has_urls and not has_vid:
        raise HTTPException(status_code=400, detail="Stream URL atau video_id tidak valid.")

    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        MUX_JOBS[job_id] = {
            "job_id": job_id,
            "status": "processing",
            "progress": 1,
            "phase": "Memulai antrean penggabungan...",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "final_size": 0,
            "title": body.title,
            "out_ext": "mp4",
            "media_type": "video/mp4",
            "created_at": time.time(),
            "error": None,
        }

    t = threading.Thread(
        target=run_mux_job,
        args=(
            job_id,
            body.video_url if has_urls else "",
            body.audio_url if has_urls else "",
            extract_yt_id(body.video_id or ""),
            body.target_height,
            body.title,
            body.audio_is_mp4,
        ),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id}


@app.get("/mux-status/{job_id}")
def get_mux_status(job_id: str):
    with JOBS_LOCK:
        job = MUX_JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job tidak ditemukan atau kedaluwarsa.")
        return {
            "job_id": job["job_id"],
            "status": job["status"],
            "progress": job["progress"],
            "phase": job["phase"],
            "downloaded_bytes": job["downloaded_bytes"],
            "total_bytes": job["total_bytes"],
            "final_size": job["final_size"],
            "error": job["error"],
        }


@app.get("/mux-file/{job_id}")
def get_mux_file(job_id: str, background_tasks: BackgroundTasks):
    with JOBS_LOCK:
        job = MUX_JOBS.get(job_id)
        if not job or job["status"] != "ready" or not job.get("out_file"):
            raise HTTPException(status_code=404, detail="File hasil mux belum siap atau sudah kedaluwarsa.")
        out_file = job["out_file"]
        tmp_dir = job["tmp_dir"]
        title = job["title"]
        out_ext = job.get("out_ext", "mp4")
        media_type = job.get("media_type", "video/mp4")

    safe_name = sanitize_filename(title, out_ext)
    encoded_name = quote(safe_name)

    def cleanup_after():
        with JOBS_LOCK:
            MUX_JOBS.pop(job_id, None)
        if tmp_dir:
            cleanup_dir(tmp_dir)

    background_tasks.add_task(cleanup_after)
    return FileResponse(
        path=out_file,
        media_type=media_type,
        headers={
            "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}"
        },
    )


@app.get("/mux")
def mux_streams(
    background_tasks: BackgroundTasks,
    video_url: str = Query(..., description="Direct video stream URL"),
    audio_url: str = Query(..., description="Direct audio stream URL"),
    title: str = Query("youtube_video"),
    audio_is_mp4: bool = Query(True, description="True if audio stream is m4a/aac"),
    secret: Optional[str] = Query(default=None),
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret or secret)

    if not is_allowed_stream_url(video_url) or not is_allowed_stream_url(audio_url):
        raise HTTPException(status_code=400, detail="Stream URL tidak diizinkan.")

    tmp_dir = tempfile.mkdtemp(prefix="droplink_mux_")
    vid_file = os.path.join(tmp_dir, "video.bin")
    aud_file = os.path.join(tmp_dir, "audio.bin")
    out_file = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.mp4")

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_vid = pool.submit(download_to_file, video_url, vid_file)
            f_aud = pool.submit(download_to_file, audio_url, aud_file)
            f_vid.result()
            f_aud.result()

        audio_codec_args = ["-c:a", "copy"] if audio_is_mp4 else ["-c:a", "aac", "-b:a", "192k"]
        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            vid_file,
            "-i",
            aud_file,
            "-c:v",
            "copy",
            *audio_codec_args,
            "-shortest",
            "-movflags",
            "+faststart",
            out_file,
        ]

        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
        if proc.returncode != 0 or not os.path.exists(out_file) or os.path.getsize(out_file) == 0:
            raise HTTPException(
                status_code=502,
                detail=f"ffmpeg mux failed: {proc.stderr[-500:] if proc.stderr else 'unknown error'}",
            )

        safe_name = sanitize_filename(title, "mp4")
        encoded_name = quote(safe_name)
        background_tasks.add_task(cleanup_dir, tmp_dir)

        return FileResponse(
            path=out_file,
            media_type="video/mp4",
            headers={
                "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}"
            },
        )
    except HTTPException:
        cleanup_dir(tmp_dir)
        raise
    except Exception as e:
        cleanup_dir(tmp_dir)
        raise HTTPException(status_code=500, detail=f"Mux error: {str(e)}")


@app.get("/audio-proxy")
def proxy_audio_stream(
    audio_url: str = Query(..., description="Direct audio stream URL"),
    title: str = Query("youtube_audio"),
    ext: str = Query("m4a"),
    secret: Optional[str] = Query(default=None),
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret or secret)
    if not is_allowed_stream_url(audio_url):
        raise HTTPException(status_code=400, detail="Audio stream URL tidak diizinkan.")

    safe_ext = "webm" if "webm" in ext.lower() else "m4a"
    media_type = "audio/webm" if safe_ext == "webm" else "audio/mp4"
    safe_name = sanitize_filename(title, safe_ext)
    encoded_name = quote(safe_name)

    total_size = get_content_length(audio_url)
    headers = {
        "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}",
        "Cache-Control": "no-store",
    }
    if total_size:
        headers["Content-Length"] = str(total_size)

    def iter_chunks():
        if total_size and total_size > 1024 * 1024:
            chunk_size = 4 * 1024 * 1024
            pos = 0
            while pos < total_size:
                end = min(pos + chunk_size - 1, total_size - 1)
                yield download_chunk(audio_url, pos, end)
                pos = end + 1
            return

        req = urllib.request.Request(audio_url, headers={"User-Agent": BROWSER_UA})
        with urllib.request.urlopen(req, timeout=60) as resp:
            while True:
                chunk = resp.read(1024 * 128)
                if not chunk:
                    break
                yield chunk

    return StreamingResponse(iter_chunks(), media_type=media_type, headers=headers)
