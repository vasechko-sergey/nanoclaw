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
import signal
import sys
import time
from pathlib import Path

import cv2

import colour
import pose

FRAME_W = 540
MAX_ATTEMPTS = 2
KEEP_DAYS = 30
YIELD_SLEEP = 2
MIN_READING, MAX_READING = 0.5, 5  # seconds a load reading may span
CGROUP = "/sys/fs/cgroup"
CLIP_DIR = re.compile(r"[\w-]+(/[\w-]+)?/payne/form/[\w-]{1,64}/\d{1,2}")


HDR_REASON = "ролик в HDR, на нём замер ошибается: пришли его в обычном качестве (SDR)"


class Rejected(ValueError):
    """A clip we will not measure. Another attempt would not change that."""


class Stop(BaseException):
    """SIGTERM. Not an Exception, so that it is not taken for a broken clip."""


def stop(signum, frame):
    signal.signal(signum, signal.SIG_IGN)  # once is enough: let the clean-up finish
    raise Stop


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
    if colour.transfer(d / "clip.mp4") in colour.HDR:
        raise Rejected(HDR_REASON)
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
    t0 = now()
    try:
        write_json(status, {"state": "running", "attempt": attempt, "started": t0})
        n = analyse(d, infer)
    except Stop:  # we were asked to stop: the job stays queued and this attempt does not count
        write_json(status, {"state": "queued", "attempt": attempt - 1})
        raise
    except Exception as e:  # one bad clip must not stop the batch
        final = attempt >= MAX_ATTEMPTS or isinstance(e, Rejected)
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


def usage_usec(group):
    """CPU time a cgroup has used, its descendants included."""
    return int(dict(line.split() for line in (group / "cpu.stat").read_text().splitlines())["usage_usec"])


def cgroup_usage(root=CGROUP, self_cgroup="/proc/self/cgroup"):
    """({top-level group: usec}, usec of our own group)."""
    lines = Path(self_cgroup).read_text().splitlines()
    own = next((line[3:] for line in lines if line.startswith("0::")), "/").strip("/")
    if not own:
        raise OSError("this process has no cgroup v2 group of its own")
    groups = {}
    for group in Path(root).iterdir():
        try:
            groups[group.name] = usage_usec(group)
        except OSError:  # a plain file, or a group removed while we were looking
            pass
    return groups, usage_usec(Path(root) / own)


class OthersLoad:
    """CPU cores used by all other processes since the previous call.

    Counted by cgroup: the machine-wide total in /proc/stat can miss other processes while we run.
    """

    def __init__(self, usage=None, clock=time.monotonic, sleep=time.sleep):
        self._usage, self._clock, self._sleep = usage or cgroup_usage, clock, sleep
        self._take()

    def _take(self):
        self._last = (self._clock(), *self._usage())

    def __call__(self):
        if not MIN_READING <= self._clock() - self._last[0] <= MAX_READING:
            self._take()  # an old average says nothing about now, a short one is noise
            self._sleep(1)
        t0, before, own_before = self._last
        self._take()
        t1, after, own_after = self._last
        total = sum(max(0, after[g] - before[g]) for g in before.keys() & after.keys())
        return max(0.0, (total - (own_after - own_before)) / 1e6 / (t1 - t0))


def polite(infer, others, limit, sleep=time.sleep, clock=time.monotonic):
    """`infer` that first stands still while other processes use more than `limit` cores."""

    def step(im):
        load = others()
        if load > limit:
            print(f"waiting: other processes use {load:.2f} cores", flush=True)
            since = clock()
            while load > limit:  # no upper bound: the queue can wait
                sleep(YIELD_SLEEP)
                load = others()
            print(f"resumed after {clock() - since:.0f} s: other processes use {load:.2f} cores", flush=True)
        return infer(im)

    return step


def serve():
    queue, root = Path(os.environ["FORM_QUEUE"]), os.environ["FORM_ROOT"]
    queue.mkdir(parents=True, exist_ok=True)
    others = None
    if sys.platform == "linux":
        try:
            others = OthersLoad()
        except (OSError, KeyError, ValueError) as e:
            sys.exit(f"cannot tell what other processes use, not starting: {e}")
    infer = load_model(os.environ["FORM_MODEL"], int(os.environ.get("FORM_THREADS", "2")))
    if others:
        infer = polite(infer, others, float(os.environ.get("FORM_YIELD_CORES", "0.5")))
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


def main():
    signal.signal(signal.SIGTERM, stop)
    try:
        serve()
    except Stop:
        print("form-check stopped", flush=True)


if __name__ == "__main__":
    main()
