# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["beautifulsoup4>=4.13,<5", "jsonschema[format-nongpl]>=4.23,<5"]
# ///
"""Free control only. Fixed URLs and human-written probes, no Claude or production database."""
import json
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from itertools import chain
from pathlib import Path
from subprocess import run
from time import perf_counter

from bs4 import BeautifulSoup
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'agents/battlecard-generator/scripts'))
sys.dont_write_bytecode = True
from validate import validate

schema = json.loads((ROOT / 'agents/battlecard-generator/battlecard.schema.json').read_text())
validator = Draft202012Validator(schema, format_checker=FormatChecker())

# Each fixture has a seller, the public evidence for selection, and a competitor.
# Short anchors match normalized text, never search snippets. Fail closed on drift.
SN = 'www.snitcher.com/'
CAL = 'calendly.com/'
ADACTA = SN + 'customers/adacta'
GUIDE = SN + 'guides/best-website-visitor-identification-tools'
GEO = 'support.rb2b.com/en/articles/10922296-geographical-location-faqs'
CASES = {
    'snitcher.com': (
        'GTM Platform', SN, {
            SN + 'platform': ['Snitcher scores every company against your ideal customer.',
                              'its owner hears about it in Slack.'],
            SN + 'use-cases/visitor-identification': ["Snitcher doesn't reveal anonymous people:",
                                                     'we identify the companies behind your traffic.'],
        }, [
            ('Lead Forensics', 'www.leadforensics.com/', ADACTA,
             'Adacta evaluated Leadfeeder and Lead Forensics alongside Snitcher.',
             'Get real-time alerts when a target business lands on your domain.', None,
             SN + 'platform',
             "Lead Forensics highlights fast alerts. I'd test which of those visits your reps actually want to hear about.",
             'Snitcher describes scoring visiting companies against your ideal customer.',
             'Lead Forensics advertises real-time alerts for target accounts.',
             'Which visits should trigger a call?'),
            ('Leadfeeder', 'www.leadfeeder.com/', ADACTA,
             'Adacta evaluated Leadfeeder and Lead Forensics alongside Snitcher.',
             'retarget engaged companies', 'Identify companies behind anonymous website visits',
             SN + 'platform',
             "If you're considering Leadfeeder, let's decide what should happen after a visit. Does sales need to act or do you want to run ads?",
             'Snitcher shows an example of notifying an account owner in Slack.',
             'Leadfeeder describes retargeting companies that have shown interest.',
             'Who should act on the next visit?'),
            ('RB2B', 'www.rb2b.com/', GUIDE, 'RB2B People in the US',
             'RB2B identifies the actual people (and companies)', None,
             SN + 'use-cases/visitor-identification',
             "RB2B may suit you if you need names from US traffic. With Snitcher, anonymous visits give you companies.",
             'Snitcher says it does not name anonymous visitors.',
             'RB2B limits contact identification to US visitors.',
             'Where are the visitors you need to identify?'),
            ('Leadinfo', 'www.leadinfo.com/en/', GUIDE, 'Leadinfo Companies',
             'Target companies visiting your website', None),
        ]),
    'calendly.com': (
        'Scheduling Simplified booking', CAL, {
            CAL + 'scheduling': ['Qualify, route, and schedule meetings instantly from your website.',
                                 'automations to send meeting reminders and follow-ups',
                                 'daily meeting limits, and built-in buffers']
        }, [
            ('Doodle', 'doodle.com/en/', CAL + 'blog/calendly-vs-doodle', 'Calendly vs. Doodle',
             'Group Poll Find a time that works for everyone', 'Booking Page Let clients book you',
             CAL + 'scheduling',
             "A Doodle poll makes sense for a group. For inbound sales, I'd also test routing each request to a rep.",
             'Calendly describes lead qualification and routing on your website.',
             'Doodle offers group polls to find a common time.',
             'Do you need group availability or a handoff to a rep?'),
            ('Acuity', 'acuityscheduling.com/', CAL + 'blog/calendly-versus-acuity', 'Calendly vs. Acuity',
             'Book appointments, take payments', 'Offer packages, subscriptions',
             CAL + 'scheduling',
             "If you sell appointment packages, look closely at Acuity. For a sales team, let's walk through the steps before a meeting gets booked.",
             'Calendly advertises forms that route leads before scheduling.',
             'Acuity promotes selling packages and subscriptions.',
             'Do clients buy sessions or book a sales conversation?'),
            ('YouCanBookMe', 'youcanbook.me/', CAL + 'blog/calendly-versus-youcanbookme',
             'Calendly vs. YouCanBookMe', 'Take payment when they book!',
             'scheduling solution made for small to midsize businesses', CAL + 'scheduling',
             "YouCanBookMe highlights payment at booking. If workload is the issue, I'd also test how you protect time between meetings.",
             'Calendly describes daily meeting limits and buffers.',
             'YouCanBookMe advertises collecting payment at booking.',
             'What matters more in your workflow, payment timing or time between calls?'),
            ('Microsoft Bookings', 'www.microsoft.com/en-us/microsoft-365/business/scheduling-and-booking-app',
             CAL + 'blog/calendly-versus-microsoft-bookings', 'Calendly vs. Microsoft Bookings',
             'Simplify scheduling', None),
        ]),
}


def fetch(path):
    # Fixed public URLs only. Check the one expected redirect without following it.
    result = run(['curl', '-qfsS', '--proto', '=https', '--max-time', '12',
                  '--max-filesize', '4000000', '-w', '\n%{response_code}:%{redirect_url}', 'https://' + path],
                 capture_output=True)
    data, _, header = result.stdout.rpartition(b'\n')
    status, _, target = header.partition(b':')
    if (not result.returncode and path == 'snitcher.com'
            and status in (b'301', b'302', b'307', b'308')
            and target == b'https://www.snitcher.com/'):
        return '', 'canonical'
    if result.returncode or status != b'200':
        return '', f'curl={result.returncode},http={status.decode(errors="replace")}'
    body = BeautifulSoup(data, 'html.parser')
    text = ' '.join(' '.join(body.stripped_strings).split())
    if 'Your request has been blocked' in text:
        return '', 'blocked'
    return text, 'read' if text else 'empty'


def build(row, brief, other, folder):
    name, site, _, _, _, _, seller, say, ours, theirs, ask = row
    key = name.lower().replace(' ', '-')
    urls = {seller: brief[seller], **other}
    card = dict(id=f'{key}.summary.shortlist', topic='summary',
                title=f'"We are considering {name}"',
                leadSays=[f'What about {name}?', f'We have a demo with {name}.',
                          f'How do you compare with {name}?', f'Why switch from {name}?',
                          f'My team prefers {name}.'],
                say=say, points=[ours, theirs], ask=ask,
                sources=[dict(url='https://' + url, checkedAt=stamp, kind='public')
                         for url, stamp in urls.items()])
    path = folder / (key + '.json')
    path.write_text(json.dumps([card]))
    errors = validate(path, validator)
    if errors:
        raise ValueError(errors)
    return key


def measure(domain, public, folder, workers):
    marker, base, seller_pages, rows = CASES[domain]
    started = perf_counter()
    elapsed = lambda: round(1000 * (perf_counter() - started), 2)
    before = len(public['products'])
    facts = public['facts']
    pages, results, cards = {}, {}, {}
    missed = []

    def reads(paths):
        todo = sorted(set(paths) - pages.keys() - facts.keys())
        with ThreadPoolExecutor(workers) as pool:
            jobs = {pool.submit(fetch, p): p for p in todo}
            for job in as_completed(jobs):
                path = jobs[job]
                pages[path], results[path] = job.result()
                yield path

    def read(paths):
        list(reads(paths))

    def match(path, *anchors):
        if path in pages:
            if not all(a in pages[path] for a in anchors if a):
                return False
            _, known = facts.setdefault(path, (datetime.now(timezone.utc).date().isoformat(), set()))
            known.update(a for a in anchors if a)
        return path in facts and all(a in facts[path][1] for a in anchors if a)

    if domain not in public['products']:
        read([domain])
        if results[domain] == 'canonical':
            read([base])
        else:
            pages[base] = pages[domain]
            del pages[domain]
    if not match(base, marker):
        raise ValueError(f'Unknown seller: {domain}')
    identified = elapsed()
    read([*seller_pages, *(row[2] for row in rows)])
    brief = {p: facts[p][0] for p, anchors in seller_pages.items() if match(p, *anchors)}
    if brief:
        public['products'].add(domain)
    found = [row for row in rows if match(row[2], row[3])]
    selected = elapsed()
    by_site = {row[1]: row for row in found}
    known = [s for s in by_site if s in facts]
    for site in chain(known, reads(by_site)):
        row = by_site[site]
        name, site, _, _, anchor, extra, *_ = row
        if not match(site, name, anchor, extra):
            missed.append(name)
            continue
        public['products'].add(site)
        if len(row) == 6:
            continue
        other = {site: facts[site][0]}
        if name == 'RB2B':
            read([GEO])
            if not match(GEO, 'identify contact-level contacts exclusively within the United States.'):
                missed.append(name)
                continue
            other = {GEO: facts[GEO][0]}
        if row[6] in brief:
            key = build(row, brief, other, folder)
            cards[key] = elapsed()
    fast = elapsed()
    # A narrow background read, not the entire checklist. No derived price claims.
    read([base + 'pricing', *(r[1] + ('premium/' if r[0] == 'Doodle' else 'pricing/'
          if r[0] in ('Lead Forensics', 'Leadfeeder', 'Leadinfo') else 'pricing')
          for r in rows if r[1] in public['products'])] if not public['background'] else [])
    public['background'] = True
    times = sorted(cards.values())
    return dict(domain=domain, identify_ms=identified, sources_ms=selected, control_ms=cards,
                first_ms=times[0] if times else None, three_ms=times[2] if len(times) >= 3 else None,
                fast_ms=fast, attempt_ms=elapsed(), calls=len(results),
                chars=sum(map(len, pages.values())), matched=len(found), missed=missed,
                errors={k: v for k, v in results.items() if v not in ('read', 'canonical')},
                new=len(public['products']) - before, products=sorted(public['products']))


if __name__ == '__main__':
    from tempfile import TemporaryDirectory
    for workers in (1, 5):
        for domain in CASES:
            public = dict(facts={}, products=set(), background=False)
            for phase in ('cold', 'repeat'):
                with TemporaryDirectory() as folder:
                    print(workers, phase, json.dumps(measure(domain, public, Path(folder), workers)), flush=True)
