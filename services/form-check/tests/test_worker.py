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


# ---- the clip's folder is not ours: the trainer's container can write to it ----

PRECIOUS = b"a file of the host's user"


@pytest.fixture
def outside(tmp_path):
    f = tmp_path / "precious"
    f.write_bytes(PRECIOUS)
    return f


@pytest.mark.parametrize("name", ["status.json.tmp", "points.json.gz.tmp", "status.json", "points.json.gz"])
def test_a_link_in_the_clip_folder_is_never_written_through(clip, outside, name):
    d, job, root = clip
    (d / name).symlink_to(outside)
    worker.run_job(job, root, lambda im: PERSON)
    assert outside.read_bytes() == PRECIOUS
    assert status(d)["state"] == "done" and not (d / "points.json.gz").is_symlink()


def test_a_link_under_the_name_of_a_coming_frame_leads_nowhere(clip, outside):
    d, job, root = clip

    def plant(im):
        (d / "frames").mkdir(exist_ok=True)
        if not (d / "frames" / "00003.jpg").is_symlink():
            (d / "frames" / "00003.jpg").symlink_to(outside)
        return PERSON

    worker.run_job(job, root, plant)
    assert outside.read_bytes() == PRECIOUS
    assert status(d)["state"] == "done"
    assert len(list((d / "frames").iterdir())) == 10 and not (d / "frames" / "00003.jpg").is_symlink()


def test_a_link_in_place_of_the_frames_folder_is_replaced(clip, tmp_path):
    d, job, root = clip
    other = tmp_path / "other"
    other.mkdir()
    (other / "keep.jpg").write_bytes(PRECIOUS)
    (d / "frames").symlink_to(other)
    worker.run_job(job, root, lambda im: PERSON)
    assert [p.name for p in other.iterdir()] == ["keep.jpg"]
    assert not (d / "frames").is_symlink() and len(list((d / "frames").iterdir())) == 10


@pytest.mark.parametrize("level", [0, 1, 2])  # <n>, <batch>, form
def test_a_folder_swapped_during_the_count_leads_nowhere(clip, tmp_path, level):
    d, job, root = clip
    swapped, moved = [d, d.parent, d.parent.parent][level], tmp_path / "moved"
    trap = tmp_path / "trap"
    there = trap / d.relative_to(swapped)
    there.mkdir(parents=True)

    def swap(im):
        if not swapped.is_symlink():
            swapped.rename(moved)
            swapped.symlink_to(trap)
        return PERSON

    worker.run_job(job, root, swap)
    assert list(there.iterdir()) == []
    real = moved / d.relative_to(swapped)
    assert status(real)["state"] == "done" and (real / "points.json.gz").exists()


def linked(d, tmp_path):
    (d / "clip.mp4").rename(tmp_path / "video.mp4")
    (d / "clip.mp4").symlink_to(tmp_path / "video.mp4")


def piped(d, tmp_path):
    (d / "clip.mp4").unlink()
    os.mkfifo(d / "clip.mp4")


def folder(d, tmp_path):
    (d / "clip.mp4").unlink()
    (d / "clip.mp4").mkdir()


@pytest.mark.parametrize("make", [linked, piped, folder])
def test_a_clip_that_is_not_a_regular_file_is_refused(clip, tmp_path, make):
    d, job, root = clip
    make(d, tmp_path)
    seen = []
    worker.run_job(job, root, seen.append)
    assert (status(d)["state"], status(d)["attempt"]) == ("failed", 1) and not job.exists() and not seen


@pytest.mark.parametrize("text", ["[]", "null", '"x"', "[" * 40000, '{"state": "running", "attempt": "2"}',
                                  json.dumps({"state": "done", "x": "x" * 70000})])
def test_an_odd_status_counts_as_none(clip, text):
    d, job, root = clip
    (d / "status.json").write_text(text)
    worker.run_job(job, root, lambda im: PERSON)
    assert (status(d)["state"], status(d)["attempt"]) == ("done", 1)


def test_a_pipe_as_status_does_not_block(clip):
    d, job, root = clip
    os.mkfifo(d / "status.json")
    worker.run_job(job, root, lambda im: PERSON)
    assert status(d)["state"] == "done"


def test_cleanup_takes_a_number_only_and_passes_over_odd_files(clip):
    d, job, root = clip
    for text in ('{"finished": "yesterday"}', "[]", '{"finished": true}', '{"finished": null}'):
        (d / "status.json").write_text(text)
        worker.cleanup(root, now=lambda: 10**10)
        assert (d / "clip.mp4").exists()


def test_cleanup_deletes_nothing_through_a_link(clip, tmp_path):
    d, _, root = clip
    victim = tmp_path / "victim"
    (victim / "frames").mkdir(parents=True)
    (victim / "clip.mp4").write_bytes(PRECIOUS)
    (victim / "status.json").write_text('{"finished": 1}')
    (d.parent / "2").symlink_to(victim)  # a clip folder that is a link
    (d / "status.json").write_text('{"finished": 1}')
    (d / "frames").symlink_to(victim)  # frames that are a link
    worker.cleanup(root, now=lambda: 10**10)
    assert (victim / "clip.mp4").exists() and (victim / "frames").exists()
    assert not (d / "clip.mp4").exists() and not os.path.lexists(d / "frames")


# ---- what one clip may cost ----

def test_a_clip_over_five_minutes_is_refused_and_leaves_nothing(clip, monkeypatch):
    d, job, root = clip
    monkeypatch.setattr(worker, "MAX_FRAMES", 9)  # the clip has 10
    worker.run_job(job, root, lambda im: PERSON)
    assert (status(d)["state"], status(d)["reason"]) == ("failed", "ролик длиннее пяти минут, такой не считаю")
    assert not job.exists()
    assert sorted(p.name for p in d.iterdir()) == ["clip.mp4", "status.json"]
    assert not (job.parent / ".work").exists()


def test_as_many_frames_as_allowed_are_counted(clip, monkeypatch):
    d, job, root = clip
    monkeypatch.setattr(worker, "MAX_FRAMES", 10)
    worker.run_job(job, root, lambda im: PERSON)
    assert status(d)["state"] == "done"
    assert worker.MIN_FREE == 3 * 1024**3


def test_five_minutes_of_frames_is_the_limit():
    assert worker.MAX_FRAMES == 1600


def test_without_room_the_job_stays_and_no_attempt_is_used(clip, capsys):
    d, job, root = clip
    queue, memory, pauses = job.parent, {}, []
    for _ in range(3):
        assert worker.turn(queue, root, lambda im: PERSON, memory, sleep=pauses.append, free=lambda fd: worker.MIN_FREE - 1)
    assert job.exists() and not (d / "status.json").exists()
    assert pauses == [worker.PAUSE] * 3 and worker.PAUSE >= 30
    assert capsys.readouterr().out.count("no room") == 1
    assert worker.turn(queue, root, lambda im: PERSON, memory, sleep=pauses.append, free=lambda fd: worker.MIN_FREE)
    assert status(d)["state"] == "done" and len(pauses) == 3


def full(*args, **kwargs):
    raise OSError(28, "No space left on device")


def test_a_status_that_cannot_be_written_does_not_end_the_service(clip, monkeypatch, capsys):
    d, job, root = clip
    pauses = []
    monkeypatch.setattr(worker, "write_json", full)
    assert worker.turn(job.parent, root, full, {}, sleep=pauses.append)
    assert job.exists() and pauses == [worker.PAUSE]
    assert "No space left" in capsys.readouterr().err


def test_a_job_that_is_stuck_is_put_aside_so_that_the_others_go_on(clip, tmp_path):
    d, job, root = clip
    (d / "status.json").mkdir()  # nothing can be written under this name
    second = d.parent / "2"
    second.mkdir()
    (second / "clip.mp4").write_bytes((d / "clip.mp4").read_bytes())
    later = job.parent / "z.json"
    later.write_text(json.dumps({"clip_dir": str(second)}))
    os.utime(job, (100, 100))
    memory, now = {}, [1000.0]
    turn = lambda: worker.turn(job.parent, root, lambda im: PERSON, memory, sleep=lambda s: None, clock=lambda: now[0])
    assert turn() and job.exists()
    assert turn() and status(second)["state"] == "done"
    assert not turn()  # the stuck one waits
    assert os.stat(job).st_mtime == 100  # the host takes a new time of a queue file for a sign of life
    now[0] += worker.ASIDE
    assert turn()


def test_nothing_a_job_raises_ends_the_loop(clip, monkeypatch):
    d, job, root = clip
    monkeypatch.setattr(worker, "run_job", lambda *a, **k: 1 / 0)
    assert worker.turn(job.parent, root, lambda im: PERSON, {}, sleep=lambda s: None)
    assert job.exists()


def test_status_is_touched_while_frames_are_made(clip):
    d, job, root = clip
    times = []

    def watch(im):
        times.append((d / "status.json").stat().st_mtime)
        os.utime(d / "status.json", (100, 100))  # the next touch must bring it back to now
        return PERSON

    worker.run_job(job, root, watch)
    assert len(times) == 10 and all(t > 100 for t in times)


def test_work_left_by_a_service_that_died_is_removed_at_its_start(tmp_path):
    (tmp_path / ".work" / "frames").mkdir(parents=True)
    worker.clear_work(tmp_path)
    assert not (tmp_path / ".work").exists()


# ---- the clean-up ----

def old_clip(root, *parts):
    """A counted clip that finished long ago."""
    d = root.joinpath(*parts)
    d.mkdir(parents=True)
    (d / "clip.mp4").write_bytes(b"video")
    (d / "status.json").write_text('{"state": "done", "finished": 1}')
    return d


def test_a_number_too_large_to_count_with_does_not_end_the_cleanup(clip):
    d, _, root = clip
    (d / "status.json").write_text('{"finished": 1%s}' % ("0" * 400))
    worker.tidy(root)
    assert (d / "clip.mp4").exists()


def test_a_folder_that_raises_while_cleaned_leaves_the_others_to_be_cleaned(clip, monkeypatch, capsys):
    _, _, root = clip
    bad = old_clip(root, "owner", "payne", "form", "a", "1")
    good = old_clip(root, "owner", "payne", "form", "b", "1")
    nested = old_clip(root, "team", "lena", "payne", "form", "a", "1")
    real = worker.discard

    def deep(name, folder):
        if os.fstat(folder).st_ino == bad.stat().st_ino:
            raise RecursionError("folders nested too deep")
        real(name, folder)

    monkeypatch.setattr(worker, "discard", deep)
    worker.cleanup(root)
    assert (bad / "clip.mp4").exists()
    assert not (good / "clip.mp4").exists() and not (nested / "clip.mp4").exists()
    assert "nested too deep" in capsys.readouterr().err


def test_nothing_the_search_raises_ends_the_service(clip, monkeypatch, capsys):
    monkeypatch.setattr(worker, "cleanup", lambda root: (_ for _ in ()).throw(RecursionError("too deep")))
    worker.tidy(clip[2])
    assert "too deep" in capsys.readouterr().err


def test_cleanup_does_not_walk_through_the_memory_of_agents(clip, monkeypatch):
    _, _, root = clip
    (root / "owner" / "greg" / "memories" / "deep").mkdir(parents=True)
    (root / "owner" / "payne" / "memories" / "deep").mkdir(parents=True)
    seen, real = [], os.scandir
    monkeypatch.setattr(os, "scandir", lambda path=".": seen.append(str(path)) or real(path))
    worker.cleanup(root)
    assert seen and not [p for p in seen if "memories" in p]


def test_old_videos_go_when_there_is_no_room_but_not_each_minute(clip):
    d, job, root = clip
    old = old_clip(root, "owner", "payne", "form", "a", "1")
    memory, now, gone_before_the_wait = {}, [1000.0], []

    def look():
        worker.turn(job.parent, root, lambda im: PERSON, memory, clock=lambda: now[0], free=lambda fd: 0,
                    sleep=lambda s: gone_before_the_wait.append(not (old / "clip.mp4").exists()))

    look()
    assert gone_before_the_wait == [True] and job.exists()
    (old / "clip.mp4").write_bytes(b"video")
    now[0] += 599
    look()
    assert (old / "clip.mp4").exists()
    now[0] += 1
    look()
    assert not (old / "clip.mp4").exists()


def test_a_queue_file_that_is_gone_is_left_out(clip, tmp_path):
    d, job, root = clip
    (job.parent / "gone.json").symlink_to(tmp_path / "nothing")  # listed, and not there at the look at its time
    assert worker.turn(job.parent, root, lambda im: PERSON, {}, sleep=lambda s: None)
    assert status(d)["state"] == "done"
