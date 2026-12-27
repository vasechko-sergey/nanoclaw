"""The colour transfer of a clip, read from the box headers of an mp4 or mov file."""
import struct

HDR = {16, 18}  # PQ, HLG
VISUAL_ENTRY = 78  # bytes of a video sample entry before its own boxes


def boxes(f, start, end):
    """(name, payload start, payload end) of each box between `start` and `end`. Stops at the first broken one."""
    while start + 8 <= end:
        f.seek(start)
        head = f.read(16)
        if len(head) < 8:
            return
        size, name = struct.unpack(">I4s", head[:8])
        header = 8
        if size == 1 and len(head) == 16:  # 64-bit size
            size, header = struct.unpack(">Q", head[8:])[0], 16
        elif size == 0:  # to the end
            size = end - start
        if size < header:
            return
        yield name, start + header, min(start + size, end)
        start += size


def inside(f, span, *path):
    """The spans of all boxes at `path` below `span`."""
    if not path:
        yield span
        return
    for name, start, end in boxes(f, *span):
        if name == path[0]:
            yield from inside(f, (start, end), *path[1:])


def transfer(path):
    """Transfer characteristics of the video track, or None if the file does not say."""
    try:
        with open(path, "rb") as f:
            for mdia in inside(f, (0, f.seek(0, 2)), b"moov", b"trak", b"mdia"):
                if not any(f.seek(start + 8) and f.read(4) == b"vide" for start, _ in inside(f, mdia, b"hdlr")):
                    continue
                for start, end in inside(f, mdia, b"minf", b"stbl", b"stsd"):
                    for _, entry, entry_end in boxes(f, start + 8, end):  # after version, flags and count
                        for colr, _end in inside(f, (entry + VISUAL_ENTRY, entry_end), b"colr"):
                            f.seek(colr)
                            data = f.read(8)
                            if len(data) == 8 and data[:4] in (b"nclx", b"nclc"):
                                return int.from_bytes(data[6:8], "big")
    except OSError:
        pass
    return None
