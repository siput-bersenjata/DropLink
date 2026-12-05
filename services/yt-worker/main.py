import os
import re
import uuid
import shutil
import tempfile
import subprocess
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Optional
from urllib.parse import quote, urlparse, parse_qs

from fastapi import FastAPI, HTTPException, Query, BackgroundTasks, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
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
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def download_to_file(url: str, dest_path: str):
    total_size = get_content_length(url)
    # Use multi-part Range requests (4MB chunks) to bypass YouTube's single-stream 60KB/s throttling!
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
                    out.write(fut.result())
        return

    req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest_path, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 256)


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
        # Download video + audio in parallel to local temp files (much faster than ffmpeg HTTP)
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_vid = pool.submit(download_to_file, video_url, vid_file)
            f_aud = pool.submit(download_to_file, audio_url, aud_file)
            f_vid.result()
            f_aud.result()

        # Copy video & copy audio directly when MP4+M4A (0% CPU, ~1-2 seconds!)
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

        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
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

    req = urllib.request.Request(audio_url, headers={"User-Agent": BROWSER_UA})
    try:
        resp = urllib.request.urlopen(req, timeout=60)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Upstream audio fetch failed: {str(e)}")

    headers = {
        "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}",
        "Cache-Control": "no-store",
    }
    clen = resp.headers.get("Content-Length")
    if clen:
        headers["Content-Length"] = clen

    def iter_chunks():
        try:
            while True:
                chunk = resp.read(1024 * 128)
                if not chunk:
                    break
                yield chunk
        finally:
            resp.close()

    return StreamingResponse(iter_chunks(), media_type=media_type, headers=headers)


@app.get("/download")
def download_media(
    background_tasks: BackgroundTasks,
    url: str = Query(..., description="YouTube URL"),
    mode: str = Query("video", pattern="^(video|audio)$"),
    height: int = Query(720, ge=144, le=4320),
    ext: str = Query("mp4", pattern="^(mp4|mp3|m4a)$"),
    bitrate: int = Query(192, ge=64, le=320),
    title: str = Query("youtube_media"),
    secret: Optional[str] = Query(default=None),
    x_worker_secret: Optional[str] = Header(default=None),
):
    verify_secret(x_worker_secret or secret)

    tmp_dir = tempfile.mkdtemp(prefix="droplink_yt_")
    out_template = os.path.join(tmp_dir, f"{uuid.uuid4().hex}.%(ext)s")

    if mode == "video":
        fmt_selector = f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<={height}]+bestaudio/best[height<={height}]/best"
        ydl_opts = {
            **get_base_ydl_opts(tmp_dir),
            "format": fmt_selector,
            "merge_output_format": "mp4",
            "outtmpl": out_template,
            "postprocessors": [
                {"key": "FFmpegVideoConvertor", "preferedformat": "mp4"}
            ],
        }
        final_ext = "mp4"
        media_type = "video/mp4"
    else:
        audio_codec = "m4a" if ext == "m4a" else "mp3"
        ydl_opts = {
            **get_base_ydl_opts(tmp_dir),
            "format": "bestaudio/best",
            "outtmpl": out_template,
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": audio_codec,
                    "preferredquality": str(bitrate),
                }
            ],
        }
        final_ext = audio_codec
        media_type = "audio/mp4" if audio_codec == "m4a" else "audio/mpeg"

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            ydl.download([url])

        files = os.listdir(tmp_dir)
        valid_files = [f for f in files if f != "cookies.txt"]
        if not valid_files:
            raise HTTPException(status_code=500, detail="File hasil download kosong.")

        target_file = None
        for f in valid_files:
            if f.endswith(f".{final_ext}"):
                target_file = os.path.join(tmp_dir, f)
                break
        if not target_file:
            target_file = os.path.join(tmp_dir, valid_files[0])

        safe_name = sanitize_filename(title, final_ext)
        encoded_name = quote(safe_name)

        background_tasks.add_task(cleanup_dir, tmp_dir)
        return FileResponse(
            path=target_file,
            media_type=media_type,
            headers={
                "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}"
            },
        )
    except Exception as e:
        cleanup_dir(tmp_dir)
        raise HTTPException(status_code=500, detail=f"Download worker error: {str(e)}")
