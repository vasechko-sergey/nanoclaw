# form-check pose service

Finds people and their 17 body joints in workout clips. CPU-only. One worker takes one clip at a time from a queue folder on disk and writes the joints and frames next to the clip.

It does **not** count reps, draw charts, judge technique or send anything. Those live elsewhere.

## Interface

Input: a queue file `<FORM_QUEUE>/<name>.json`

```json
{"clip_dir": "<FORM_ROOT>/<person>/payne/form/<batch>/<n>"}
```

and `clip.mp4` in that folder. `<n>` is one or two digits. A queue file that points anywhere else is dropped with a line on stderr.

Output, in the clip folder:

| File | Content |
|------|---------|
| `points.json.gz` | `{w, h, fps, frames: [{t, people: [[[x, y, conf] × 17]]}]}` in source pixels; `t` in seconds; best detection first |
| `frames/00000.jpg …` | 540 px wide; the file number is the index in `frames[]` |
| `status.json` | `{state: queued\|running\|done\|failed, attempt, frames?, seconds?, reason?, finished?}`; a running clip also has `started` |

Behaviour:

- Clips are sampled at 5 frames per second, by timestamp.
- Queue files are taken oldest first. The queue file is removed once the clip is done or has failed for good.
- A clip gets 2 attempts. This includes attempts where the process died.
- When the queue is empty, at most once a day, `clip.mp4` and `frames/` are deleted for clips that finished more than 30 days ago. `points.json.gz` and `status.json` stay.

## Environment

| Variable | Meaning |
|----------|---------|
| `FORM_QUEUE` | queue folder, created if missing (required) |
| `FORM_ROOT` | root that every clip folder must be under (required) |
| `FORM_MODEL` | path to the TorchScript model file (required) |
| `FORM_THREADS` | torch threads, default `2` |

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

Write the queue file under another name and rename it: a half-written `.json` file is dropped as unreadable. Create the clip folder before queueing it. To run a clip again, delete its `status.json` first, because the attempt count is kept there.

## Model file

Not in git. It is Ultralytics YOLO11x-pose exported to TorchScript:

- input: 640 high × 384 wide, RGB, values 0–1; frames are letterboxed on grey
- raw output: 56 × 5040 (box, confidence and 17 × `x, y, confidence` per candidate)

The confidence threshold (0.25) and non-maximum suppression (IoU 0.7) are applied in `pose.py`.
