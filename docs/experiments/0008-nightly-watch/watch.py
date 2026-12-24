# /// script
# requires-python = ">=3.13"
# dependencies = ["httpx==0.28.1"]
# ///
"""Spike for the nightly-refresh design.

Reads public vendor pages without JavaScript in several rounds and measures status,
blocking, text size, noise between reads, robots.txt and sitemap presence.
Usage: uv run watch.py <outDir> <round-label>
"""
import asyncio, hashlib, json, re, sys, time
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlparse
from urllib.robotparser import RobotFileParser
import httpx

UA = "BattlecardsWatcher/0.1 (public page check)"
URLS = Path(__file__).with_name("urls.txt").read_text().split()
SKIP = {"script", "style", "noscript", "template", "svg", "head"}
BLOCK = set("p div li tr td th h1 h2 h3 h4 h5 h6 br section article header footer nav ul ol table dd dt main aside blockquote pre option figcaption summary details".split())
MARKERS = [re.compile(p, re.I) for p in [r"just a moment", r"attention required", r"verify you are human", r"enable javascript and cookies", r"access denied", r"captcha", r"are you a robot"]]

class Text(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True); self.depth = 0; self.out = []
    def handle_starttag(self, t, a):
        if t in SKIP: self.depth += 1
        elif t in BLOCK: self.out.append("\n")
    def handle_endtag(self, t):
        if t in SKIP: self.depth = max(0, self.depth - 1)
        elif t in BLOCK: self.out.append("\n")
    def handle_data(self, d):
        if not self.depth: self.out.append(d)

def to_text(html: str) -> str:
    p = Text(); p.feed(html); p.close()
    lines = ("".join(p.out).replace(" ", " ")).split("\n")
    return "\n".join(l for l in (re.sub(r"\s+", " ", x).strip() for x in lines) if l)

async def get(c, url, hops=5):
    chain = []
    for _ in range(hops + 1):
        r = await c.get(url)
        if 300 <= r.status_code < 400 and "location" in r.headers:
            chain.append(r.status_code); url = urljoin(url, r.headers["location"]); continue
        return r, url, chain
    raise RuntimeError("too many redirects")

async def main(out: Path, label: str):
    out.mkdir(parents=True, exist_ok=True); robots = {}; res = []
    sem = asyncio.Semaphore(6)
    async with httpx.AsyncClient(headers={"user-agent": UA, "accept": "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.8"}, timeout=20, follow_redirects=False) as c:
        async def one(url):
            async with sem:
                u = urlparse(url); t0 = time.perf_counter()
                try:
                    if u.netloc not in robots:
                        try:
                            rr, _, _ = await get(c, f"{u.scheme}://{u.netloc}/robots.txt")
                            robots[u.netloc] = rr.text if rr.status_code == 200 else ""
                        except Exception: robots[u.netloc] = ""
                    rp = RobotFileParser(); rp.parse(robots[u.netloc].splitlines())
                    r, final, chain = await get(c, url)
                    text = to_text(r.text) if "html" in r.headers.get("content-type", "") else r.text
                    res.append(dict(url=url, status=r.status_code, final=final, hops=chain, ms=round((time.perf_counter()-t0)*1000),
                        htmlBytes=len(r.text), textChars=len(text), textHash=hashlib.sha256(text.encode()).hexdigest()[:16],
                        blocked=len(text) < 5000 and any(m.search(text[:3000]) for m in MARKERS),
                        robotsAllowed=rp.can_fetch(UA, url), sitemaps=len(re.findall(r"(?im)^\s*sitemap:", robots[u.netloc])), text=text))
                except Exception as e:
                    res.append(dict(url=url, status=-1, error=str(e)[:120]))
        await asyncio.gather(*(one(u) for u in URLS))
    res.sort(key=lambda r: r["url"])
    (out / f"{label}.json").write_text(json.dumps(dict(at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), results=res), indent=1))
    print(label, len(res), "pages;", sum(r.get("status") == 200 for r in res), "x200;", sum(bool(r.get("blocked")) for r in res), "blocked;", sum(r.get("robotsAllowed") is False for r in res), "robots-disallow")

asyncio.run(main(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "r1"))
