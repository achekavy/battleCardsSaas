# /// script
# requires-python = ">=3.13"
# ///
"""Compare rounds written by watch.py: noise between reads, small texts, redirects.
Usage: uv run analyze.py <outDir> r1 r2 [r3 ...]"""
import difflib, json, sys
from pathlib import Path
out = Path(sys.argv[1]); rounds = [json.loads((out / f"{r}.json").read_text())["results"] for r in sys.argv[2:]]
base = {r["url"]: r for r in rounds[0]}
changed = 0
for r in sorted(base):
    a = base[r]; texts = [next(x for x in rd if x["url"] == r) for rd in rounds]
    diff_lines = 0; sample = []
    for prev, cur in zip(texts, texts[1:]):
        if prev.get("textHash") != cur.get("textHash"):
            d = [l for l in difflib.unified_diff(prev["text"].split("\n"), cur["text"].split("\n"), lineterm="", n=0) if l[:1] in "+-" and l[:3] not in ("+++", "---")]
            diff_lines += len(d); sample += d[:4]
    if diff_lines: changed += 1
    print(f'{a["status"]} {a["textChars"]:>7} ch hops={a["hops"]} diff={diff_lines:>3} {r}')
    for s in sample[:4]: print("      ", s[:150])
print(f"\npages={len(base)} changed_between_rounds={changed} small_text(<1500ch)={sum(a['textChars']<1500 for a in base.values())}")
