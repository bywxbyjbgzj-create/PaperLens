"""Local paper vocabulary coverage. Never send text or queries to a remote service."""
import hashlib
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

from .. import db
from ..extensions import catalog, pack_cache
from ..extensions.manifest import TERM_PACK

SPACE = re.compile(r'\s+')
WORD = re.compile(r'[a-z0-9_]+')
# Avoid common prose and ambiguous English function words (e.g. related work).
NOISE = {'work', 'it', 'or', 'in', 'is', 'as', 'at', 'on', 'an', 'of', 'to', 'we', 'by'}


def normal(value):
    return SPACE.sub(' ', value or '').strip().casefold()


def active(pack, scoped_ids):
    return pack["enabled"] and (not pack["boundCollectionIds"] or pack["id"] in scoped_ids)


def analyze(paper, terms, packs, enabled, installed):
    title = normal(paper.get('title'))
    body = normal(paper.get('fullTextClean'))
    abstract = normal(paper.get('abstractText'))
    text = '\n'.join((title, abstract, body))
    surfaces = defaultdict(set)
    sources = defaultdict(set)
    labels = {}
    local = set()
    ignored = set()

    def register(term, pid=None):
        key = normal(term['termEn'])
        if not key:
            return
        if term.get('ignored'):
            ignored.add(key)
            return
        if pid:
            sources[key].add(pid)
        else:
            local.add(key)
        labels.setdefault(key, term['termEn'])
        for value in [key, term.get('termZh'), *(term.get('aliases') or [])]:
            value = normal(value)
            if 2 <= len(value) <= 160 and value not in NOISE:
                surfaces[value].add(key)

    for term in terms:
        ids = term.get('packIds') or ([term['packId']] if term.get('packId') else [])
        if not ids or any(pid in enabled or pid not in installed for pid in ids):
            register(term)
    for pid, entries in packs.items():
        for term in entries:
            register(term, pid)

    # Index candidate starts once. Match longest non-overlapping labels; skip ambiguous aliases.
    by_start = defaultdict(list)
    for surface, keys in surfaces.items():
        if len(keys) > 1 and surface not in keys:
            continue
        key = surface if surface in keys else next(iter(keys))
        if key not in ignored:
            first = WORD.match(surface)
            by_start[first.group() if first else surface[0]].append((surface, key))
    for choices in by_start.values():
        choices.sort(key=lambda x: -len(x[0]))
    counts = Counter()
    weights = Counter()
    end = 0
    for match in re.finditer(r'[a-z0-9_]+|[^\sa-z0-9_]', text):
        i = match.start()
        if i < end:
            continue
        for surface, key in by_start.get(match.group(), ()):
            j = i + len(surface)
            if not text.startswith(surface, i):
                continue
            if WORD.match(surface[-1]) and WORD.match(text, j):
                continue
            counts[key] += 1
            weights[key] += 4 if i < len(title) else 2 if i <= len(title)+len(abstract) else 1
            end = j
            break

    missing = counts.keys() - local
    groups = defaultdict(list)
    for key in sorted(missing, key=lambda k: (-weights[k], k)):
        for pid in sorted(sources[key] - enabled):
            groups[pid].append(key)
    rows = [dict(id=pid, gain=len(keys), score=sum(min(weights[k], 10) for k in keys),
                 examples=[labels[k] for k in keys[:6]], installed=pid in installed)
            for pid, keys in groups.items()]
    rows.sort(key=lambda r: (-r['score'], -r['gain'], r['id']))
    details = [dict(name=labels[key], hits=counts[key], covered=key in local)
               for key in sorted(counts, key=lambda k: (k in local, -counts[k], k))]
    return dict(total=len(counts), covered=len(counts)-len(missing), fullText=bool(body), details=details,
                scanned=len(packs), recommendations=rows)


def report(paper_id, official):
    with db.get_conn() as conn:
        row = conn.execute("SELECT title, abstract_text, full_text_clean, collection_id FROM papers WHERE id=?", (paper_id,)).fetchone()
        if not row:
            return None
        paper = dict(title=row['title'], abstractText=row['abstract_text'], fullTextClean=row['full_text_clean'])
        cids = {r[0] for r in conn.execute('SELECT collection_id FROM paper_collections WHERE paper_id=?', (paper_id,))} or {row['collection_id']}
    installed = {p['id']: p for p in db.list_term_packs()}
    with db.get_conn() as conn:
        in_scope = {pid for pid, p in installed.items() if p['boundCollectionIds'] and
                    cids.intersection(db._expand_collection_ids_in_conn(conn, p['boundCollectionIds']))}
    enabled = {pid for pid, p in installed.items() if active(p, in_scope)}
    terms = db.list_terms()
    packs = {p['id']: catalog.bundled_pack(p['id'])['terms'] for p in catalog.BUNDLED['packs']}
    for term in terms:
        for pid in term.get('packIds') or ([term['packId']] if term.get('packId') else []):
            if pid in installed and pid not in enabled:
                packs.setdefault(pid, []).append(term)

    folder = Path(__file__).resolve().parents[1] / 'extensions' / 'trial'
    if not folder.is_dir():
        folder = Path(__file__).resolve().parents[3] / 'frontend/src/components/marketplace/trial'
    files = {p.stem: p for p in folder.glob('*.json')}
    for item in official['packs']:
        data = pack_cache.read(item['sha256'])
        if data is None and item['id'] in files:
            data = files[item['id']].read_bytes()
        if not data or hashlib.sha256(data).hexdigest() != item['sha256']:
            continue
        try:
            catalog.verify_signature(data, item['signature'])
            pack = TERM_PACK.validate(json.loads(data), trusted=True)
            if pack['id'] == item['id']:
                packs[pack['id']] = pack['terms']
        except (ValueError, TypeError):
            continue
    signed_ids = {p['id'] for p in official['packs']}
    for pid, path in files.items():
        if not official['configured'] or (pid.endswith('-extra') and pid not in signed_ids):
            packs[pid] = json.loads(path.read_bytes())['terms']
    return analyze(paper, terms, packs, enabled, installed)
