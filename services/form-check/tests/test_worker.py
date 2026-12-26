import gzip
import json
import os
from pathlib import Path

import cv2
import numpy as np
import pytest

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


def test_machine_busy_time_leaves_out_idle_iowait_steal_and_guest(tmp_path):
    stat = tmp_path / "stat"
    stat.write_text("cpu  100 200 300 4000 500 60 70 80 90 10\ncpu0 1 1 1 1 1 1 1 1 1 1\n")
    assert worker.proc_busy(stat) == pytest.approx(730 / os.sysconf("SC_CLK_TCK"))


def test_others_load_is_the_machine_minus_our_own_share_since_the_previous_call():
    readings = iter([(100.0, 10.0, 50.0), (107.0, 13.0, 52.0), (107.5, 14.0, 53.0), (108.0, 14.0, 53.0)])
    now = {}

    def busy():
        now["busy"], now["own"], now["clock"] = next(readings)
        return now["busy"]

    others = worker.OthersLoad(busy, lambda: now["own"], lambda: now["clock"])
    assert others() == pytest.approx(2.0)  # 7 busy seconds, 3 of them ours, over 2 seconds
    assert others() == 0.0                 # our share is larger than the tick counters show
    assert others() == 0.0                 # no time has passed


def test_polite_waits_while_others_compute_then_infers_once_per_frame():
    loads = iter([3.0, 0.6, 0.5, 0.0])
    log = []

    def infer(im):
        log.append(("infer", im))
        return PERSON

    step = worker.polite(infer, lambda: next(loads), 0.5, lambda s: log.append(("sleep", s)))
    assert step("a") == PERSON
    assert log == [("sleep", 2), ("sleep", 2), ("infer", "a")]
    del log[:]
    step("b")  # a quiet reading: no sleep
    assert log == [("infer", "b")]
