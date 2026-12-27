import gzip
import json
import os
import signal
import struct
from pathlib import Path

import cv2
import numpy as np
import pytest

import colour
import pose
import worker

PERSON = [[[10.0, 20.0, 0.9]] * 17]


@pytest.fixture
def clip(tmp_path):
    """A 2-second 90x160 clip at 15 fps in a real clip folder, plus its queue file."""
    d = tmp_path / "root" / "owner" / "payne" / "form" / "2026-12-26" / "1"
    d.mkdir(parents=True)
    out = cv2.VideoWriter(str(d / "clip.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), 15, (90, 160))
    for i in range(30):
        out.write(np.full((160, 90, 3), i * 8, np.uint8))
    out.release()
    queue = tmp_path / "queue"
    queue.mkdir()
    job = queue / "2026-12-26-1.json"
    job.write_text(json.dumps({"clip_dir": str(d)}))
    return d, job, tmp_path / "root"


def status(d):
    return json.loads((d / "status.json").read_text())


def test_done_clip_has_joints_and_one_frame_per_sample(clip):
    d, job, root = clip
    worker.run_job(job, root, lambda im: PERSON)
    points = json.loads(gzip.open(d / "points.json.gz", "rt").read())
    assert (points["w"], points["h"], points["fps"]) == (90, 160, 5)
    assert len(points["frames"]) == 10 == len(list((d / "frames").glob("*.jpg")))
    assert points["frames"][0]["people"] == PERSON
    assert status(d)["state"] == "done" and not job.exists()


def test_failing_clip_is_retried_once_then_given_up(clip):
    d, job, root = clip

    def broken(im):
        raise RuntimeError("boom")

    worker.run_job(job, root, broken)
    assert status(d)["state"] == "queued" and job.exists()
    worker.run_job(job, root, broken)
    assert status(d) | {"finished": 0} == {"state": "failed", "attempt": 2, "reason": "boom", "finished": 0}
    assert not job.exists()


def test_clip_that_killed_the_worker_twice_is_given_up(clip):
    d, job, root = clip
    (d / "status.json").write_text(json.dumps({"state": "running", "attempt": 2}))
    worker.run_job(job, root, lambda im: PERSON)
    assert status(d)["state"] == "failed" and not job.exists()


@pytest.mark.parametrize("bad", [
    "/etc",
    "{root}/owner/payne/memories",
    "{root}/owner/payne/form/../../../x/payne/form/a/1/../../..",
    "",
    "{tmp}/outside/x/payne/form/a/1",
    "{root}/owner/payne/form/link/1",  # a symlink to the folder above
])
def test_job_outside_the_clip_folders_is_dropped(clip, tmp_path, monkeypatch, bad):
    _, job, root = clip
    outside = tmp_path / "outside" / "x" / "payne" / "form" / "a" / "1"
    outside.mkdir(parents=True)
    link = root / "owner" / "payne" / "form" / "link" / "1"
    link.parent.mkdir()
    link.symlink_to(outside)
    monkeypatch.chdir(tmp_path)  # "" means the current folder
    value = bad.format(root=root, tmp=tmp_path)
    target = Path(os.path.realpath(value))
    if value != "/etc":
        target.mkdir(parents=True, exist_ok=True)  # it exists, so only the containment check can refuse it
    job.write_text(json.dumps({"clip_dir": value}))
    worker.run_job(job, root, lambda im: PERSON)
    assert not job.exists()
    assert not (target / "status.json").exists() and not (target / "frames").exists()


def test_job_for_an_unwritable_clip_folder_is_dropped(clip, capsys):
    d, job, root = clip
    d.chmod(0o555)
    try:
        worker.run_job(job, root, lambda im: PERSON)
    finally:
        d.chmod(0o755)
    assert not job.exists() and not (d / "status.json").exists()
    assert "clip folder is not writable" in capsys.readouterr().err


def test_lost_frame_is_retried_once_then_given_up(clip, monkeypatch):
    d, job, root = clip
    monkeypatch.setattr(worker.cv2, "imwrite", lambda *args: False)
    worker.run_job(job, root, lambda im: PERSON)
    assert (status(d)["state"], status(d)["reason"]) == ("queued", "frame write failed") and job.exists()
    worker.run_job(job, root, lambda im: PERSON)
    assert (status(d)["state"], status(d)["reason"]) == ("failed", "frame write failed") and not job.exists()


def test_unreadable_clip_fails_with_a_reason(clip):
    d, job, root = clip
    (d / "clip.mp4").write_bytes(b"not a video")
    worker.run_job(job, root, lambda im: PERSON)
    assert status(d)["reason"] in ("clip does not open", "clip has no frames")


def test_cleanup_removes_video_and_frames_after_30_days_only(clip):
    d, job, root = clip
    worker.run_job(job, root, lambda im: PERSON)
    done = status(d)["finished"]
    worker.cleanup(root, now=lambda: done + 29 * 86400)
    assert (d / "clip.mp4").exists()
    worker.cleanup(root, now=lambda: done + 31 * 86400)
    assert not (d / "clip.mp4").exists() and not (d / "frames").exists()
    assert (d / "points.json.gz").exists() and (d / "status.json").exists()


def test_decode_maps_back_to_source_pixels_and_drops_duplicates():
    out = np.zeros((56, 3), np.float32)
    for i, conf in enumerate((0.9, 0.8, 0.1)):  # a person, the same person again, noise
        out[:5, i] = [192, 320, 100, 200, conf]
        out[5:, i] = np.tile([192, 320, 0.7], 17)
    people = pose.decode(out, s=0.5, dx=12, dy=0)
    assert len(people) == 1
    assert people[0][0] == pytest.approx([360, 640, 0.7], abs=1e-3)


def test_job_for_a_missing_clip_folder_is_dropped(clip):
    _, job, root = clip
    gone = root / "owner" / "payne" / "form" / "2026-12-26" / "2"
    job.write_text(json.dumps({"clip_dir": str(gone)}))
    worker.run_job(job, root, lambda im: PERSON)
    assert not job.exists() and not gone.exists()


@pytest.mark.parametrize("before", [{"state": "done", "attempt": 2}, {"state": "failed", "attempt": 2}])
def test_clip_queued_again_gets_its_attempts_back(clip, before):
    d, job, root = clip
    (d / "status.json").write_text(json.dumps(before))
    worker.run_job(job, root, lambda im: PERSON)
    assert (status(d)["state"], status(d)["attempt"]) == ("done", 1)
    assert (d / "points.json.gz").exists() and not job.exists()


def cgroups(tmp_path, own="/user.slice/w.service", **usec):
    """A fake cgroup tree: top-level groups with the given usage, our own group below user.slice."""
    root = tmp_path / "cgroup"
    for name, used in {**usec, "user.slice/w.service": 7}.items():
        d = root / name.replace("_slice", ".slice")
        d.mkdir(parents=True, exist_ok=True)
        (d / "cpu.stat").write_text(f"usage_usec {used}\nuser_usec 1\n")
    (root / "cgroup.controllers").write_text("cpu memory\n")
    self_cgroup = tmp_path / "self"
    self_cgroup.write_text(f"0::{own}\n")
    return root, self_cgroup


def test_usage_is_read_per_top_level_group_and_for_our_own(tmp_path):
    root, self_cgroup = cgroups(tmp_path, system_slice=500, user_slice=90)
    assert worker.cgroup_usage(root, self_cgroup) == ({"system.slice": 500, "user.slice": 90}, 7)


@pytest.mark.parametrize("own", ["/", "/user.slice/gone.service"])
def test_usage_cannot_be_read_without_a_group_of_our_own(tmp_path, own):
    root, self_cgroup = cgroups(tmp_path, own=own, user_slice=90)
    with pytest.raises(OSError):
        worker.cgroup_usage(root, self_cgroup)


class Machine:
    """A fake clock and fake cgroup counters; `run` lets time pass at the given loads, in cores."""

    def __init__(self):
        self.t, self.system, self.user, self.own, self.slept, self.other = 100.0, 0, 0, 0, [], 0.0

    def run(self, seconds, ours=0.0):
        self.t += seconds
        self.system += self.other * seconds * 1e6
        self.user += ours * seconds * 1e6
        self.own += ours * seconds * 1e6

    def sleep(self, seconds):
        self.slept.append(seconds)
        self.run(seconds)

    def others(self):
        return worker.OthersLoad(lambda: ({"system.slice": self.system, "user.slice": self.user}, self.own),
                                 lambda: self.t, self.sleep)


def test_others_load_is_every_group_minus_our_own():
    m = Machine()
    others = m.others()
    m.other = 1.0
    m.run(2, ours=2.0)
    assert others() == pytest.approx(1.0) and m.slept == []


@pytest.mark.parametrize("age", [0.1, 3600])
def test_a_reading_too_short_or_too_old_is_taken_again(age):
    m = Machine()
    others = m.others()
    m.run(age)          # quiet all that time
    m.other = 1.5       # and busy only now
    assert others() == pytest.approx(1.5) and m.slept == [1]


@pytest.mark.parametrize("before, after", [
    ({"system.slice": 10}, {"system.slice": 10, "machine.slice": 10**12}),  # a group appears
    ({"system.slice": 10, "machine.slice": 10**12}, {"system.slice": 10}),  # a group disappears
    ({"system.slice": 10**12}, {"system.slice": 10}),                       # recreated under the same name
])
def test_a_group_that_comes_or_goes_does_not_distort_the_load(before, after):
    readings, t = iter([(before, 0), (after, 0)]), iter([0.0, 2.0, 2.0])
    others = worker.OthersLoad(lambda: next(readings), lambda: next(t), None)
    assert others() == 0.0


def test_worker_waits_for_load_that_starts_while_it_is_running(capsys):
    m = Machine()
    frames = []

    def infer(im):
        frames.append(m.t)
        if im == "b":
            m.other = 1.0       # someone else starts while we compute
        m.run(1.4, ours=2.0)
        return PERSON

    def sleep(seconds):
        m.sleep(seconds)
        if len(m.slept) == 4:
            m.other = 0.0       # and finishes

    others = m.others()
    step = worker.polite(infer, others, 0.5, sleep, lambda: m.t)
    m.run(1)
    step("a")
    step("b")
    assert m.slept == []
    step("c")
    assert m.slept == [2, 2, 2, 2, 2] and len(frames) == 3
    assert capsys.readouterr().out.splitlines() == [
        "waiting: other processes use 1.00 cores",
        "resumed after 10 s: other processes use 0.00 cores",
    ]


@pytest.fixture
def sigterm():
    before = signal.signal(signal.SIGTERM, worker.stop)
    yield
    signal.signal(signal.SIGTERM, before)


def test_sigterm_puts_the_clip_back_without_counting_the_attempt(clip, monkeypatch, sigterm, capsys):
    d, job, root = clip
    (d / "status.json").write_text(json.dumps({"state": "queued", "attempt": 1}))

    def infer(im):
        os.kill(os.getpid(), signal.SIGTERM)
        return PERSON

    monkeypatch.setenv("FORM_QUEUE", str(job.parent))
    monkeypatch.setenv("FORM_ROOT", str(root))
    monkeypatch.setenv("FORM_MODEL", "unused")
    monkeypatch.setattr(worker.sys, "platform", "darwin")  # no yielding here
    monkeypatch.setattr(worker, "load_model", lambda path, threads: infer)
    assert worker.main() is None  # a normal return: exit code 0
    assert (status(d)["state"], status(d)["attempt"]) == ("queued", 1) and job.exists()
    assert "form-check stopped" in capsys.readouterr().out


def test_on_linux_it_does_not_start_if_it_cannot_yield(tmp_path, monkeypatch, sigterm):
    def unreadable():
        raise OSError("no group of its own")

    monkeypatch.setenv("FORM_QUEUE", str(tmp_path / "queue"))
    monkeypatch.setenv("FORM_ROOT", str(tmp_path))
    monkeypatch.setattr(worker.sys, "platform", "linux")
    monkeypatch.setattr(worker, "cgroup_usage", unreadable)
    with pytest.raises(SystemExit, match="not starting: no group of its own"):
        worker.main()


def box(name, *payload, wide=False):
    body = b"".join(payload)
    if wide:  # 64-bit size
        return struct.pack(">I4sQ", 1, name, 16 + len(body)) + body
    return struct.pack(">I4s", 8 + len(body), name) + body


def colr(transfer, kind=b"nclx"):
    return box(b"colr", kind, struct.pack(">HHH", 9, transfer, 9), b"\0" if kind == b"nclx" else b"")


def track(handler, *extensions, codec=b"avc1"):
    entry = box(codec, bytes(78), *extensions)
    stsd = box(b"stsd", bytes(4), struct.pack(">I", 1), entry)
    hdlr = box(b"hdlr", bytes(8), handler, bytes(13))
    return box(b"trak", box(b"tkhd", bytes(84)), box(b"mdia", hdlr, box(b"minf", box(b"stbl", stsd))))


def movie(*tracks, wide=False):
    """An mp4 without any picture: header, media data, then the description, as phones write it."""
    return box(b"ftyp", b"isom") + box(b"mdat", bytes(64), wide=wide) + box(b"moov", box(b"mvhd", bytes(100)), *tracks)


@pytest.mark.parametrize("data, transfer", [
    (movie(track(b"vide", colr(18))), 18),
    (movie(track(b"vide", box(b"avcC", bytes(20)), colr(16, b"nclc"), codec=b"hvc1")), 16),
    (movie(track(b"vide", colr(1)), wide=True), 1),
    (movie(track(b"soun", colr(18)), track(b"vide", colr(1))), 1),  # only the video track counts
    (movie(track(b"vide", box(b"avcC", bytes(20)))), None),         # no colour box
    (movie(track(b"vide", box(b"colr", b"prof", bytes(40)))), None),
])
def test_transfer_is_read_from_the_colour_box_of_the_video_track(tmp_path, data, transfer):
    (tmp_path / "clip.mp4").write_bytes(data)
    assert colour.transfer(tmp_path / "clip.mp4") == transfer


HDR = movie(track(b"vide", colr(18)))


@pytest.mark.parametrize("data", [
    b"", b"not a video", HDR[:-1], HDR[:-12], HDR[:100],
    struct.pack(">I4s", 3, b"moov"),                  # a size smaller than the header
    struct.pack(">I4sQ", 1, b"moov", 2**64 - 1),      # a size far past the end
    struct.pack(">I4s", 1, b"moov"),                  # the 64-bit size is missing
    box(b"moov", box(b"trak", box(b"mdia", box(b"hdlr", b"ab")))),
])
def test_a_broken_file_has_no_transfer_and_raises_nothing(tmp_path, data):
    (tmp_path / "clip.mp4").write_bytes(data)
    assert colour.transfer(tmp_path / "clip.mp4") in (None, 18)


def test_a_missing_file_has_no_transfer(tmp_path):
    assert colour.transfer(tmp_path / "clip.mp4") is None


@pytest.mark.parametrize("transfer", [16, 18])
def test_hdr_clip_fails_at_once_without_running_the_model(clip, transfer):
    d, job, root = clip
    (d / "clip.mp4").write_bytes(movie(track(b"vide", colr(transfer))))
    frames = []
    worker.run_job(job, root, frames.append)
    assert status(d) | {"finished": 0} == {
        "state": "failed", "attempt": 1, "finished": 0,
        "reason": "ролик в HDR, на нём замер ошибается: пришли его в обычном качестве (SDR)",
    }
    assert not frames and not job.exists() and not (d / "frames").exists()
