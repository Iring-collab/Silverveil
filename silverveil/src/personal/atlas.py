"""Silverveil local host for public ARGENT. Each request owns one isolated data directory.

This adapter uses the upstream validator, immutable publisher, materializer and
retriever. No Git process, sync worker, network call or auxiliary database.
"""
import json
import os
from pathlib import Path
import sys
import tempfile

BASE = Path(__file__).resolve().parents[3] / "repo"
sys.path.insert(0, str(BASE / "memory_sync"))
import merge
import recall_v2
import write_event
from authority_paths import LAYOUT, MARKER, atlas_path

def current(root):
    try:
        view, raw = recall_v2.read_source(root)
        if view.get("unindexed_event_count"):
            raise ValueError("index is behind")
    except (FileNotFoundError, ValueError):
        merge.materialize(root)
        view, raw = recall_v2.read_source(root)
    return view, raw

def run(root, job):
    if os.environ.get("ARGENT_TRUSTED_PRIVATE") != "1":
        raise ValueError("single-user context required")
    if job["op"] == "start":
        # Only install the public data layout. Examples and starter personas
        # have no place in a user's own library, even momentarily.
        marker = root / MARKER
        marker.parent.mkdir(parents=True, exist_ok=True)
        with marker.open("x", encoding="utf8") as f:
            json.dump(LAYOUT, f)
        atlas_path(root, "memory/events").mkdir(parents=True, exist_ok=True)
    target = atlas_path(root, "memory/events")
    if job["op"] in ("start", "put"):
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            for obj in job["events"]:
                name = obj["record_id"]
                if not name.isascii() or not name.replace("-", "").isalnum():
                    raise ValueError("invalid event name")
                f = Path(tmp) / (name + ".json")
                f.write_bytes((json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode())
                write_event.publish(root, f)
        merge.materialize(root)
    view, raw = current(root)
    if job["op"] == "recall":
        try:
            shadow = json.loads((root / "memory/merged/recall_v2.json").read_bytes())
            hits = recall_v2.search_refs(shadow, raw, job["query"], 8)
        except (FileNotFoundError, KeyError, ValueError):
            shadow = recall_v2.build_shadow(view, raw)
            recall_v2.atomic_write(root / "memory/merged/recall_v2.json", shadow)
            hits = recall_v2.search_refs(shadow, raw, job["query"], 8)
        return {"hits": [r["record_ids"] for r in hits]}
    if job["op"] not in ("start", "put", "read"):
        raise ValueError("unknown action")
    if any(view["review"].values()):
        raise ValueError("unresolved event graph")
    active = [key for group in view["active"] for key in group["record_ids"]]
    events = [json.loads(p.read_bytes()) for p in sorted(target.glob("*.json"))]
    groups = [g["record_ids"] for g in view["active"] if len(g["record_ids"]) > 1]
    return {"events": events, "active": active, "duplicates": groups}

if __name__ == "__main__":
    home = Path(sys.argv[1]).resolve()
    for line in sys.stdin.buffer:
        request = json.loads(line)
        folder = Path(request.pop("root")).resolve()
        if folder == home or not folder.is_relative_to(home):
            raise ValueError("unexpected data directory")
        result = run(folder, request)
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode() + b"\n")
        sys.stdout.buffer.flush()
        del line, request, folder, result
