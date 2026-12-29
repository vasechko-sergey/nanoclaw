"""Form-check worker: takes one clip at a time from the queue and writes joints and frames next to it.

Queue file  <queue>/<name>.json  {"clip_dir": "<root>/<person>/payne/form/<batch>/<n>"}
Reads       <clip_dir>/clip.mp4
Writes      <clip_dir>/points.json.gz, frames/00000.jpg ..., status.json

The trainer's container can write to the clip folder, the service runs outside
any container. So nothing in that folder is trusted: it is opened once, without
following a link, and used by its descriptor; whatever is written is made in
<queue>/.work and moved in.
"""
import gzip
import json
import os
import re
import shutil
import signal
import stat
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
MAX_FRAMES = 1600  # five minutes at 5 frames a second, and some
MIN_FREE = 3 * 1024**3  # bytes free on the disk of the clips before one is started
MAX_JSON = 64 * 1024
TIDY_WHEN_SHORT = 600  # seconds between two clean-ups while there is no room
PAUSE = 60  # seconds to stand still after a job that had to stay in the queue
ASIDE = 600  # seconds a job that nothing could be written for leaves the others alone
MIN_READING, MAX_READING = 0.5, 5  # seconds a load reading may span
CGROUP = "/sys/fs/cgroup"
CLIP_DIR = re.compile(r"[\w-]+(/[\w-]+)?/payne/form/[\w-]{1,64}/\d{1,2}")


HDR_REASON = "ролик в HDR, на нём замер ошибается: пришли его в обычном качестве (SDR)"
LONG_REASON = "ролик длиннее пяти минут, такой не считаю"
NOT_A_FILE_REASON = "вместо видео лежит не файл"


class Rejected(ValueError):
    """A clip we will not measure. Another attempt would not change that."""


class Stop(BaseException):
    """SIGTERM. Not an Exception, so that it is not taken for a broken clip."""


def stop(signum, frame):
    signal.signal(signum, signal.SIG_IGN)  # once is enough: let the clean-up finish
    raise Stop


def write_json(folder, work, name, data):
    """`name` in the folder `folder` (a descriptor). The rename replaces a link under that name, it does not follow it."""
    tmp = work / name
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    os.replace(tmp, name, dst_dir_fd=folder)


def read_json(path, folder=None):
    """The object in a JSON file of at most 64 KB, else {}. A link is not followed, a pipe not waited for."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_JSON:
                return {}
            data = json.loads(os.read(fd, MAX_JSON))
        finally:
            os.close(fd)
    except (OSError, ValueError, RecursionError):
        return {}
    return data if isinstance(data, dict) else {}


def open_clip(root, value):
    """A descriptor of the job's folder, only if it is an existing clip folder under `root` with no link on the way."""
    if not isinstance(value, str) or not os.path.isabs(value):
        raise ValueError(f"not a clip folder: {value}")
    for base in (os.path.abspath(root), os.path.realpath(root)):
        rel = os.path.relpath(os.path.normpath(value), base)
        if CLIP_DIR.fullmatch(rel):
            break
    else:
        raise ValueError(f"not a clip folder: {value}")
    folder = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for name in rel.split("/"):
            below = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=folder)
            os.close(folder)
            folder = below
        if not os.access(".", os.W_OK, dir_fd=folder):
            raise ValueError("clip folder is not writable")
    except OSError:
        os.close(folder)
        raise ValueError(f"not a clip folder: {value}") from None
    except ValueError:
        os.close(folder)
        raise
    return folder


def discard(name, folder):
    """Removes what lies under `name` in the folder: a link goes itself, not what it points to."""
    try:
        if stat.S_ISDIR(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
            shutil.rmtree(name, dir_fd=folder)
        else:
            os.unlink(name, dir_fd=folder)
    except FileNotFoundError:
        pass


def take_clip(folder, to):
    """A second name for clip.mp4 in our own folder: what is read from then on cannot be swapped under the reader."""
    try:
        if not stat.S_ISREG(os.stat("clip.mp4", dir_fd=folder, follow_symlinks=False).st_mode):
            raise Rejected(NOT_A_FILE_REASON)
        os.link("clip.mp4", to, src_dir_fd=folder, follow_symlinks=False)
    except FileNotFoundError:
        raise ValueError("clip does not open") from None
    if not stat.S_ISREG(os.lstat(to).st_mode):  # swapped between the two looks
        raise Rejected(NOT_A_FILE_REASON)


def touch(folder):
    """A sign of life for the host, which takes a long silence for a counting that stands still."""
    try:
        os.utime("status.json", dir_fd=folder, follow_symlinks=False)
    except OSError:
        pass


def analyse(folder, work, infer):
    """clip.mp4 -> frames/*.jpg and points.json.gz. Returns the number of frames."""
    video = work / "clip.mp4"
    take_clip(folder, video)
    if colour.transfer(video) in colour.HDR:
        raise Rejected(HDR_REASON)
    frames_dir = work / "frames"
    frames_dir.mkdir()
    frames, size = [], None
    for t, im in pose.sample(str(video)):
        if len(frames) == MAX_FRAMES:
            raise Rejected(LONG_REASON)
        size = im.shape[1], im.shape[0]
        frames.append({"t": t, "people": infer(im)})
        small = cv2.resize(im, (FRAME_W, round(FRAME_W * size[1] / size[0])), interpolation=cv2.INTER_AREA)
        if not cv2.imwrite(str(frames_dir / f"{len(frames) - 1:05d}.jpg"), small, [cv2.IMWRITE_JPEG_QUALITY, 70]):
            raise OSError("frame write failed")
        touch(folder)
    if not frames:
        raise ValueError("clip has no frames")
    points = work / "points.json.gz"
    with gzip.open(points, "wt") as f:
        json.dump({"w": size[0], "h": size[1], "fps": pose.FPS, "frames": frames}, f)
    discard("frames", folder)
    os.rename(frames_dir, "frames", dst_dir_fd=folder)
    os.replace(points, "points.json.gz", dst_dir_fd=folder)
    return len(frames)


def free_bytes(folder):
    disk = os.fstatvfs(folder)
    return disk.f_bavail * disk.f_frsize


def clear_work(queue):
    shutil.rmtree(queue / ".work", ignore_errors=True)


def count(job, folder, work, infer, now):
    """The clip of one job: its status, and the job removed once the clip is done or has failed for good."""
    def save(data):
        write_json(folder, work, "status.json", data)

    last = read_json("status.json", folder)  # attempts count within one queue job: a done or failed clip starts over
    attempt = 1
    if last.get("state") in ("running", "queued") and type(last.get("attempt")) is int:
        attempt = max(0, last["attempt"]) + 1
    if attempt > MAX_ATTEMPTS:  # the process died twice on this clip
        save({"state": "failed", "attempt": attempt - 1, "reason": "worker died on this clip", "finished": now()})
        job.unlink()
        return
    t0 = now()
    try:
        save({"state": "running", "attempt": attempt, "started": t0})
        n = analyse(folder, work, infer)
    except Stop:  # we were asked to stop: the job stays queued and this attempt does not count
        try:
            save({"state": "queued", "attempt": attempt - 1})
        except OSError as e:
            print(f"{job.name}: {e}", file=sys.stderr, flush=True)
        raise
    except Exception as e:  # one bad clip must not stop the batch
        final = attempt >= MAX_ATTEMPTS or isinstance(e, Rejected)
        save({"state": "failed" if final else "queued", "attempt": attempt, "reason": str(e)[:300], "finished": now()})
        if final:
            job.unlink()
        return
    save({"state": "done", "attempt": attempt, "frames": n, "seconds": round(now() - t0), "finished": now()})
    job.unlink()


def run_job(job, root, infer, now=time.time, free=free_bytes):
    """One queue file. Returns None, or why it stays in the queue and the caller should wait: "no room" or "stuck"."""
    try:
        folder = open_clip(root, read_json(job).get("clip_dir"))
    except ValueError as e:
        print(f"drop {job.name}: {e}", file=sys.stderr, flush=True)
        job.unlink()
        return None
    work = job.parent / ".work"  # on the same disk as the clips: things are moved from here, not copied
    try:
        if free(folder) < MIN_FREE:
            return "no room"
        clear_work(job.parent)
        work.mkdir()
        count(job, folder, work, infer, now)
        return None
    except OSError as e:  # the status could not be written
        print(f"{job.name} stays: {e}", file=sys.stderr, flush=True)
        return "stuck"
    finally:
        clear_work(job.parent)
        os.close(folder)


def turn(queue, root, infer, memory, sleep=time.sleep, clock=time.monotonic, **job_args):
    """Takes the oldest job there is to take. False when there was none.

    `memory` is kept from one call to the next: which jobs are put aside until
    when, and whether the lack of room has been said. A queue file is never
    touched for that: the host reads its time.
    """
    jobs = []
    for p in queue.glob("*.json"):
        if clock() >= memory.get(p.name, 0):
            try:
                jobs.append((p.stat().st_mtime, p.name, p))
            except FileNotFoundError:  # gone since it was listed
                pass
    if not jobs:
        return False
    job = min(jobs)[2]
    try:
        left = run_job(job, root, infer, **job_args)
    except Exception as e:  # nothing that lies in a folder may end the service: systemd would start it again and again
        print(f"{job.name} stays: {e!r}", file=sys.stderr, flush=True)
        left = "stuck"
    if left == "no room" and not memory.get("short"):
        print(f"no room: less than {MIN_FREE >> 30} GB free, the queue waits", flush=True)
    memory["short"] = left == "no room"
    if left == "no room" and clock() >= memory.get("tidy", 0):  # old videos are what could make room
        tidy(root)
        memory["tidy"] = clock() + TIDY_WHEN_SHORT
    if left == "stuck":
        memory[job.name] = clock() + ASIDE
    if left:
        sleep(PAUSE)
    return True


def cleanup(root, now=time.time):
    """Video and frames live 30 days; joints, charts and history stay."""
    # A person's folder, or one level below it. Not "**": that would walk through every agent's memory.
    found = [p for above in ("*", "*/*") for p in Path(root).glob(f"{above}/payne/form/*/*/status.json")]
    for status in found:
        try:
            folder = open_clip(root, os.path.abspath(status.parent))
        except ValueError:
            continue
        try:
            finished = read_json("status.json", folder).get("finished")
            if type(finished) in (int, float) and now() - finished > KEEP_DAYS * 86400:
                discard("clip.mp4", folder)
                discard("frames", folder)
        except Exception as e:  # whatever lies there: the next folder is cleaned, the service goes on
            print(f"not cleaned {status.parent}: {e!r}", file=sys.stderr, flush=True)
        finally:
            os.close(folder)


def tidy(root):
    """`cleanup` that never ends the service: it runs again after each start and would meet the same folder."""
    try:
        cleanup(root)
    except Exception as e:
        print(f"cleanup: {e!r}", file=sys.stderr, flush=True)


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
    clear_work(queue)
    print("form-check ready", flush=True)
    cleaned, memory = 0.0, {}
    while True:
        if turn(queue, root, infer, memory):
            continue
        if time.time() - cleaned > 86400:
            tidy(root)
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
