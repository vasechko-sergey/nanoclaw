"""Joint detection for one clip: people and their 17 joints on every sampled frame. No reps, no judgement."""
import cv2
import numpy as np

FPS = 5                 # frames per second to analyse
NET_W, NET_H = 384, 640  # portrait input the model was exported with
CONF, IOU = 0.25, 0.7


def letterbox(im):
    """Fit `im` into the net's input, centred on grey. Returns the image, scale and offsets."""
    h, w = im.shape[:2]
    s = min(NET_W / w, NET_H / h)
    nw, nh = round(w * s), round(h * s)
    out = np.full((NET_H, NET_W, 3), 114, np.uint8)
    dx, dy = (NET_W - nw) // 2, (NET_H - nh) // 2
    out[dy:dy + nh, dx:dx + nw] = cv2.resize(im, (nw, nh), interpolation=cv2.INTER_LINEAR)
    return out, s, dx, dy


def nms(boxes, scores, thr=IOU):
    order, keep = scores.argsort()[::-1], []
    area = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
    while order.size:
        i, rest = order[0], order[1:]
        keep.append(int(i))
        lt = np.maximum(boxes[i, :2], boxes[rest, :2])
        rb = np.minimum(boxes[i, 2:], boxes[rest, 2:])
        inter = np.clip(rb - lt, 0, None).prod(1)
        order = rest[inter / (area[i] + area[rest] - inter + 1e-9) <= thr]
    return keep


def decode(out, s, dx, dy):
    """Raw net output (56, N) -> people, each 17 x [x, y, confidence] in source pixels, best first."""
    p = out.T[out[4] > CONF]
    if not len(p):
        return []
    boxes = np.concatenate([p[:, :2] - p[:, 2:4] / 2, p[:, :2] + p[:, 2:4] / 2], 1)
    people = []
    for i in nms(boxes, p[:, 4]):
        k = p[i, 5:].reshape(17, 3).copy()
        k[:, 0], k[:, 1] = (k[:, 0] - dx) / s, (k[:, 1] - dy) / s
        people.append(np.round(k, 3).tolist())
    return people


def sample(path, fps=FPS):
    """Yield (time in seconds, frame) about `fps` times a second, by timestamp: phone clips have variable frame rate."""
    cap, nxt = cv2.VideoCapture(path), 0.0
    if not cap.isOpened():
        raise ValueError("clip does not open")
    while cap.grab():
        t = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
        if t + 1e-3 < nxt:
            continue
        ok, im = cap.retrieve()
        if ok:
            yield round(t, 3), im
            nxt = max(nxt + 1 / fps, t)
    cap.release()
