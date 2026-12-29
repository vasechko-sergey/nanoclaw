# form-check pose service

Finds people and their 17 body joints in workout clips. CPU-only. One worker takes one clip at a time from a queue folder on disk and writes the joints and frames next to the clip.

It does **not** count reps, draw charts, judge technique or send anything. Those live elsewhere.

## Interface

Input: a queue file `<FORM_QUEUE>/<name>.json`

```json
{"clip_dir": "<FORM_ROOT>/<person>/payne/form/<batch>/<n>"}
```

and `clip.mp4` in that folder. `<n>` is one or two digits. A queue file that points anywhere else, to a folder that does not exist, or through a link below `FORM_ROOT`, is dropped with a line on stderr.

The producer must write the queue file under another name (not ending in `.json`) and rename it into place, because an unreadable queue file is dropped.

Output, in the clip folder:

| File | Content |
|------|---------|
| `points.json.gz` | `{w, h, fps, frames: [{t, people: [[[x, y, conf] × 17]]}]}` in source pixels; `t` in seconds; best detection first |
| `frames/00000.jpg …` | 540 px wide; the file number is the index in `frames[]` |
| `status.json` | `{state: queued\|running\|done\|failed, attempt, frames?, seconds?, reason?, finished?}`; a running clip also has `started` |

Behaviour:

- Clips are sampled at 5 frames per second, by timestamp. A clip with more than 1600 frames (over five minutes) is failed at once and nothing of it is kept.
- A clip is started only with 3 GB free on its disk. Without that the job stays queued, no attempt is used, one line is logged and the worker looks again every minute.
- `frames/` and `points.json.gz` appear when the clip is done, not while it is counted. The time of `status.json` moves with every frame.
- The clip folder can be written by others, so the worker trusts nothing in it: it works on the folder's descriptor, follows no link, reads only a regular `clip.mp4` and a `status.json` of at most 64 KB, and makes everything in `<FORM_QUEUE>/.work/` (emptied at each start) before moving it in. `FORM_QUEUE` and `FORM_ROOT` must therefore be on one file system.
- A job whose status cannot be written stays queued, is logged and is left alone for ten minutes, so that the others go on. The worker does not exit over what lies in a folder.
- Send SDR H.264: an HDR clip (HLG or PQ in the `colr` box of the video track) is failed at once, without a second attempt, because its brightness is decoded differently on Linux and macOS and the measurement goes wrong.
- Queue files are taken oldest first. The queue file is removed once the clip is done or has failed for good.
- A queued clip gets 2 attempts. This includes attempts where the process died. Queueing a `done` or `failed` clip again starts over.
- Stopping the service (SIGTERM) in the middle of a clip puts the job back in the queue and does not count the attempt.
- When the queue is empty, at most once a day, and every ten minutes while there is no room, `clip.mp4` and `frames/` are deleted for clips that finished more than 30 days ago. `points.json.gz` and `status.json` stay.

## Yielding the CPU

Before every frame the worker works out how many cores all other processes used since the previous reading, from the cgroup v2 counters: `usage_usec` of every top-level group in `/sys/fs/cgroup`, minus that of its own group. The machine-wide total in `/proc/stat` is not used, because it can miss other processes while the worker runs. A reading that spans more than 5 seconds or less than 0.5 is taken again over 1 second.

While the load is above `FORM_YIELD_CORES` the worker sleeps 2 seconds and reads again, with no upper bound: other work on the machine comes first and the queue can wait. It logs one line when a wait begins and one when it ends. So a clip takes longer on a busy machine, and `seconds` in `status.json` includes the waiting. Load that starts in the middle of a frame is noticed before the next one.

`Nice` and `CPUWeight` on the unit are not enough for this: they only rank the worker against its neighbours in the same cgroup branch, and Docker containers live in another one.

On Linux the worker does not start if it cannot read its own cgroup v2 group, so run it as a service or in another group of its own. On other systems it does not wait.

## Environment

| Variable | Meaning |
|----------|---------|
| `FORM_QUEUE` | queue folder, created if missing (required) |
| `FORM_ROOT` | root that every clip folder must be under (required) |
| `FORM_MODEL` | path to the TorchScript model file (required) |
| `FORM_THREADS` | torch threads, default `2` |
| `FORM_YIELD_CORES` | cores other processes may use before the worker waits, default `0.5` |

## Run

Python 3.11.

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
export FORM_QUEUE=/path/to/queue FORM_ROOT=/path/to/root FORM_MODEL=/path/to/model.torchscript
python worker.py          # prints "form-check ready"
python -m pytest -q       # tests, no model needed
```

## Put a clip in by hand

```bash
d="$FORM_ROOT/<person>/payne/form/manual/1"
mkdir -p "$d" && cp some-video.mp4 "$d/clip.mp4"
printf '{"clip_dir": "%s"}' "$d" > "$FORM_QUEUE/manual-1.tmp"
mv "$FORM_QUEUE/manual-1.tmp" "$FORM_QUEUE/manual-1.json"
cat "$d/status.json"      # once the worker has picked it up
```

Create the clip folder before queueing it. To run a finished clip again, queue it again. This works only while the video is kept (30 days).

## Model file

Not in git. It is Ultralytics YOLO11x-pose exported to TorchScript:

- input: 640 high × 384 wide, RGB, values 0–1; frames are letterboxed on grey
- raw output: 56 × 5040 (box, confidence and 17 × `x, y, confidence` per candidate)

The confidence threshold (0.25) and non-maximum suppression (IoU 0.7) are applied in `pose.py`.
