#!/usr/bin/env bash
# frontend-manifest.sh — record build provenance for a frontend dist before it
# is uploaded anywhere. The 2026-12-10 audit found the live Cloudflare bundle
# matched no artifact on disk; this manifest is what makes every future deploy
# traceable to a source tree and a build.
#
# Usage: scripts/frontend-manifest.sh <dist-dir> [out-file]
# Writes <out-file> (default: <dist-dir>/../dist-manifest.json).
set -euo pipefail

DIST="${1:?usage: frontend-manifest.sh <dist-dir> [out-file]}"
OUT="${2:-$(dirname "$DIST")/dist-manifest.json}"
DIST="$(cd "$DIST" && pwd)"

if [ ! -f "$DIST/index.html" ]; then
  echo "not a dist dir (no index.html): $DIST" >&2
  exit 1
fi

GIT_REV=""
if GIT_DIR_CANDIDATE="$(git -C "$DIST" rev-parse --show-toplevel 2>/dev/null)"; then
  GIT_REV="$(git -C "$DIST" rev-parse HEAD 2>/dev/null || true)"
  GIT_DIRTY="$(git -C "$GIT_DIR_CANDIDATE" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
fi

export DIST GIT_REV GIT_DIRTY
python3 - "$DIST" "$OUT" <<'PY'
import hashlib, json, os, re, subprocess, sys, datetime

dist, out = sys.argv[1], sys.argv[2]
git_rev = os.environ.get("GIT_REV") or None
git_dirty = os.environ.get("GIT_DIRTY")

def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

index_html = os.path.join(dist, "index.html")
src = open(index_html, "r", encoding="utf-8", errors="replace").read()
entries = re.findall(r'(?:src|href)="(\./assets/[^"]+\.(?:js|css))"', src)

assets = {}
total = 0
files = 0
for root, _dirs, names in os.walk(os.path.join(dist, "assets")):
    for n in names:
        p = os.path.join(root, n)
        rel = os.path.relpath(p, dist)
        size = os.path.getsize(p)
        total += size
        files += 1
        if rel.lstrip("./") in {e.lstrip("./") for e in entries} or rel in entries:
            assets[rel] = {"sha256": sha256(p), "bytes": size}

manifest = {
    "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    "distPath": dist,
    "gitRev": git_rev,
    "gitDirtyPaths": int(git_dirty) if git_dirty not in (None, "") else None,
    "indexHtml": {"sha256": sha256(index_html), "bytes": os.path.getsize(index_html)},
    "entryAssets": assets,
    "assetFiles": files,
    "assetBytes": total,
}
with open(out, "w") as f:
    json.dump(manifest, f, indent=2, sort_keys=True)
    f.write("\n")
print(f"wrote {out}: entry {', '.join(a.split('/')[-1] for a in assets)}, {files} asset files, {total} B")
PY
