"""Form-check worker: takes one clip at a time from the queue and writes joints and frames next to it.

Queue file  <queue>/<name>.json  {"clip_dir": "<root>/<person>/payne/form/<batch>/<n>"}
Reads       <clip_dir>/clip.mp4
Writes      <clip_dir>/points.json.gz, frames/00000.jpg ..., status.json
"""
import gzip
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

import cv2

import pose

FRAME_W = 540
MAX_ATTEMPTS = 2
KEEP_DAYS = 30
YIELD_SLEEP = 2
CLIP_DIR = re.compile(r"[\w-]+(/[\w-]+)?/payne/form/[\w-]{1,64}/\d{1,2}")


def write_json(path, data):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    os.replace(tmp, path)


def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def clip_dir(root, value):
    """The job's folder, only if it is an existing clip folder under `root`."""
    d = Path(os.path.realpath(value))
    rel = os.path.relpath(d, os.path.realpath(root))
    if not CLIP_DIR.fullmatch(rel) or not d.is_dir():
        raise ValueError(f"not a clip folder: {value}")
    if not os.access(d, os.W_OK):
        raise ValueError("clip folder is not writable")
    return d


def analyse(d, infer):
    """clip.mp4 -> frames/*.jpg and points.json.gz. Returns the number of frames."""
    frames_dir = d / "frames"
    shutil.rmtree(frames_dir, ignore_errors=True)
    frames_dir.mkdir()
    frames, size = [], None
    for t, im in pose.sample(str(d / "clip.mp4")):
        size = im.shape[1], im.shape[0]
        frames.append({"t": t, "people": infer(im)})
        small = cv2.resize(im, (FRAME_W, round(FRAME_W * size[1] / size[0])), interpolation=cv2.INTER_AREA)
        if not cv2.imwrite(str(frames_dir / f"{len(frames) - 1:05d}.jpg"), small, [cv2.IMWRITE_JPEG_QUALITY, 70]):
            raise OSError("frame write failed")
    if not frames:
        raise ValueError("clip has no frames")
    tmp = d / "points.json.gz.tmp"
    with gzip.open(tmp, "wt") as f:
        json.dump({"w": size[0], "h": size[1], "fps": pose.FPS, "frames": frames}, f)
    os.replace(tmp, d / "points.json.gz")
    return len(frames)


def run_job(job, root, infer, now=time.time):
    """One queue file. It is removed once the clip is done or has failed for good."""
    try:
        d = clip_dir(root, read_json(job)["clip_dir"])
    except (KeyError, TypeError, ValueError) as e:
        print(f"drop {job.name}: {e}", file=sys.stderr, flush=True)
        job.unlink()
        return
    status = d / "status.json"
    last = read_json(status)  # attempts count within one queue job: a done or failed clip starts over
    attempt = (last.get("attempt", 0) if last.get("state") in ("running", "queued") else 0) + 1
    if attempt > MAX_ATTEMPTS:  # the process died twice on this clip
        write_json(status, {"state": "failed", "attempt": attempt - 1, "reason": "worker died on this clip", "finished": now()})
        job.unlink()
        return
    write_json(status, {"state": "running", "attempt": attempt, "started": now()})
    t0 = now()
    try:
        n = analyse(d, infer)
    except Exception as e:  # one bad clip must not stop the batch
        final = attempt >= MAX_ATTEMPTS
        write_json(status, {"state": "failed" if final else "queued", "attempt": attempt, "reason": str(e)[:300], "finished": now()})
        if final:
            job.unlink()
        return
    write_json(status, {"state": "done", "attempt": attempt, "frames": n, "seconds": round(now() - t0), "finished": now()})
    job.unlink()


def cleanup(root, now=time.time):
    """Video and frames live 30 days; joints, charts and history stay."""
    for status in Path(root).glob("**/payne/form/*/*/status.json"):
        if now() - read_json(status).get("finished", now()) > KEEP_DAYS * 86400:
            (status.parent / "clip.mp4").unlink(missing_ok=True)
            shutil.rmtree(status.parent / "frames", ignore_errors=True)


def load_model(path, threads):
    import torch

    torch.set_num_threads(threads)
    cv2.setNumThreads(threads)
    net = torch.jit.load(path, map_location="cpu").eval()

    def infer(im):
        x, s, dx, dy = pose.letterbox(im)
        t = torch.from_numpy(x[:, :, ::-1].transpose(2, 0, 1).copy())[None].float() / 255
        with torch.inference_mode():
            out = net(t)
        return pose.decode((out[0] if isinstance(out, (tuple, list)) else out)[0].numpy(), s, dx, dy)

    return infer


def proc_busy(path="/proc/stat"):
    """CPU seconds all processes on the machine have spent working since boot."""
    with open(path) as f:
        user, nice, system, _idle, _iowait, irq, softirq = map(int, f.readline().split()[1:8])
    return (user + nice + system + irq + softirq) / os.sysconf("SC_CLK_TCK")


class OthersLoad:
    """CPU cores used by all other processes since the previous call."""

    def __init__(self, busy=proc_busy, own=time.process_time, clock=time.monotonic):
        self._read = lambda: (busy(), own(), clock())
        self._last = self._read()

    def __call__(self):
        last, self._last = self._last, self._read()
        busy, own, elapsed = (new - old for new, old in zip(self._last, last))
        return max(0.0, (busy - own) / elapsed) if elapsed > 0 else 0.0


def polite(infer, others, limit, sleep=time.sleep):
    """`infer` that first stands still while other processes use more than `limit` cores."""

    def step(im):
        while others() > limit:  # no upper bound: the queue can wait
            sleep(YIELD_SLEEP)
        return infer(im)

    return step


def main():
    queue, root = Path(os.environ["FORM_QUEUE"]), os.environ["FORM_ROOT"]
    queue.mkdir(parents=True, exist_ok=True)
    infer = load_model(os.environ["FORM_MODEL"], int(os.environ.get("FORM_THREADS", "2")))
    if os.path.exists("/proc/stat"):  # Linux only
        infer = polite(infer, OthersLoad(), float(os.environ.get("FORM_YIELD_CORES", "0.5")))
    print("form-check ready", flush=True)
    cleaned = 0.0
    while True:
        jobs = sorted(queue.glob("*.json"), key=lambda p: (p.stat().st_mtime, p.name))
        if jobs:
            run_job(jobs[0], root, infer)
            continue
        if time.time() - cleaned > 86400:
            cleanup(root)
            cleaned = time.time()
        time.sleep(5)


if __name__ == "__main__":
    main()
