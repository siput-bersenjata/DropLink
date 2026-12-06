import os
import re
import time
import uuid
import shutil
import tempfile
import threading
import subprocess
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Optional, Dict, Any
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


class MuxStartRequest(BaseModel):
    video_url: str
    audio_url: str
    title: str = "youtube_video"
    audio_is_mp4: bool = True


class AudioStartRequest(BaseModel):
    audio_url: str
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


def get_base_ydl_opts(tmp_dir: Optional[str] = None) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "extractor_args": {
            "youtube": {
                "player_client": ["tv_simply", "web_embedded", "mweb", "android_vr"],
            }
        },
    }
    if YOUTUBE_COOKIES and tmp_dir:
        cookie_path = os.path.join(tmp_dir, "cookies.txt")
        with open(cookie_path, "w", encoding="utf-8") as cf:
            cf.write(YOUTUBE_COOKIES)
        opts["cookiefile"] = cookie_path
    return opts


@app.get("/health")
def health():
    return {"status": "ok", "ffmpeg": bool(shutil.which("ffmpeg"))}


@app.get("/info")
def get_info(
    url: str = Query(..., description="YouTube URL"),
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret)
    tmp_dir = tempfile.mkdtemp(prefix="droplink_info_")

    try:
        ydl_opts = {
            **get_base_ydl_opts(tmp_dir),
            "skip_download": True,
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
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
    heights_seen = {}
    best_audio_size = 0

    for f in formats:
        acodec = f.get("acodec")
        vcodec = f.get("vcodec")
        if acodec and acodec != "none" and (not vcodec or vcodec == "none"):
            sz = f.get("filesize") or f.get("filesize_approx") or 0
            if sz > best_audio_size:
                best_audio_size = sz

    for f in formats:
        vcodec = f.get("vcodec")
        height = f.get("height")
        if vcodec and vcodec != "none" and height:
            sz = f.get("filesize") or f.get("filesize_approx") or 0
            if height not in heights_seen or sz > heights_seen[height]:
                heights_seen[height] = sz

    sorted_heights = sorted(heights_seen.keys(), reverse=True)
    video_formats = []
    for h in sorted_heights:
        if h < 144:
            continue
        est_size = heights_seen[h] + best_audio_size if heights_seen[h] else 0
        video_formats.append(
            {
                "id": f"worker_v_{h}p",
                "type": "video",
                "qualityLabel": f"{h}p",
                "height": h,
                "container": "mp4",
                "hasAudio": True,
                "hasVideo": True,
                "sizeFormatted": format_bytes(est_size),
                "source": "railway-worker",
            }
        )

    audio_formats = [
        {
            "id": "worker_a_mp3_320",
            "type": "audio",
            "qualityLabel": "320 kbps",
            "bitrate": 320,
            "container": "mp3",
            "hasAudio": True,
            "hasVideo": False,
            "sizeFormatted": format_bytes(best_audio_size),
            "source": "railway-worker",
        },
        {
            "id": "worker_a_mp3_192",
            "type": "audio",
            "qualityLabel": "192 kbps",
            "bitrate": 192,
            "container": "mp3",
            "hasAudio": True,
            "hasVideo": False,
            "sizeFormatted": format_bytes(best_audio_size),
            "source": "railway-worker",
        },
        {
            "id": "worker_a_m4a_128",
            "type": "audio",
            "qualityLabel": "128 kbps",
            "bitrate": 128,
            "container": "m4a",
            "hasAudio": True,
            "hasVideo": False,
            "sizeFormatted": format_bytes(best_audio_size),
            "source": "railway-worker",
        },
    ]

    return {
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


def run_mux_job(job_id: str, video_url: str, audio_url: str, title: str, audio_is_mp4: bool):
    tmp_dir = tempfile.mkdtemp(prefix="droplink_mux_")
    vid_file = os.path.join(tmp_dir, "video.bin")
    aud_file = os.path.join(tmp_dir, "audio.bin")
    out_file = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.mp4")

    with JOBS_LOCK:
        MUX_JOBS[job_id]["tmp_dir"] = tmp_dir
        MUX_JOBS[job_id]["phase"] = "Menghitung ukuran stream..."
        MUX_JOBS[job_id]["progress"] = 3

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
    title: str,
    bitrate_kbps: int,
    duration_seconds: int,
):
    tmp_dir = tempfile.mkdtemp(prefix="droplink_aud_")
    aud_file = os.path.join(tmp_dir, "audio_src.bin")
    out_file = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.mp3")
    safe_bitrate = bitrate_kbps if bitrate_kbps in (128, 192, 320) else 320
    clean_meta_title = re.sub(r"[\r\n\x00]+", " ", title or "YouTube Audio").strip()[:120]

    with JOBS_LOCK:
        MUX_JOBS[job_id]["tmp_dir"] = tmp_dir
        MUX_JOBS[job_id]["phase"] = "Menghitung ukuran stream audio..."
        MUX_JOBS[job_id]["progress"] = 3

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

        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["progress"] = 65
                MUX_JOBS[job_id]["phase"] = f"Mengonversi audio ke MP3 {safe_bitrate} kbps..."

        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            aud_file,
            "-vn",
            "-c:a",
            "libmp3lame",
            "-b:a",
            f"{safe_bitrate}k",
            "-id3v2_version",
            "3",
            "-metadata",
            f"title={clean_meta_title}",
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
            raise RuntimeError(f"ffmpeg mp3 encode failed: {stderr_tail or 'unknown error'}")

        final_size = os.path.getsize(out_file)
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "ready"
                MUX_JOBS[job_id]["progress"] = 100
                MUX_JOBS[job_id]["phase"] = "MP3 siap dikirim ke browser!"
                MUX_JOBS[job_id]["out_file"] = out_file
                MUX_JOBS[job_id]["out_ext"] = "mp3"
                MUX_JOBS[job_id]["media_type"] = "audio/mpeg"
                MUX_JOBS[job_id]["final_size"] = final_size
    except Exception as e:
        with JOBS_LOCK:
            if job_id in MUX_JOBS:
                MUX_JOBS[job_id]["status"] = "error"
                MUX_JOBS[job_id]["error"] = str(e)
                MUX_JOBS[job_id]["phase"] = "Gagal mengonversi ke MP3"
        cleanup_dir(tmp_dir)


@app.post("/audio-start")
def start_audio_job(
    body: AudioStartRequest,
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret)
    cleanup_expired_jobs()

    if not is_allowed_stream_url(body.audio_url):
        raise HTTPException(status_code=400, detail="Audio stream URL tidak diizinkan.")

    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        MUX_JOBS[job_id] = {
            "job_id": job_id,
            "status": "processing",
            "progress": 1,
            "phase": "Memulai konversi MP3...",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "final_size": 0,
            "title": body.title,
            "out_ext": "mp3",
            "media_type": "audio/mpeg",
            "created_at": time.time(),
            "error": None,
        }

    t = threading.Thread(
        target=run_audio_job,
        args=(job_id, body.audio_url, body.title, body.bitrate_kbps, body.duration_seconds),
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

    if not is_allowed_stream_url(body.video_url) or not is_allowed_stream_url(body.audio_url):
        raise HTTPException(status_code=400, detail="Stream URL tidak diizinkan.")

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
            "created_at": time.time(),
            "error": None,
        }

    t = threading.Thread(
        target=run_mux_job,
        args=(job_id, body.video_url, body.audio_url, body.title, body.audio_is_mp4),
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
