"""Synthetic terminology benchmark for PaperLens v1.9.8 (local & isolated only)."""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wintypes
import json
import math
import os
import platform
import random
import shutil
import sqlite3
import statistics
import subprocess
import sys
import time
import zlib
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
FORBIDDEN_DIRS = (
    Path(r"D:\PaperLensData").resolve(),
    (BACKEND_DIR / "data").resolve(),
)

# ---------- Realistic Vocabulary Pools ----------

ADJ_POOL = [
    "adaptive", "stochastic", "nonlinear", "hierarchical", "variational", "bayesian",
    "spectral", "sparse", "dense", "recurrent", "convolutional", "equivariant",
    "covariant", "asymptotic", "monotonic", "convex", "hyperbolic", "topological",
    "quantum", "relativistic", "thermodynamic", "anisotropic", "isotropic", "coherent",
    "distributed", "federated", "adversarial", "contrastive", "causal", "symbolic",
    "probabilistic", "deterministic", "multiscale", "bidirectional", "autoregressive",
    "differentiable", "parametric", "nonparametric", "orthogonal", "reversible",
    "resonant", "dielectric", "ferromagnetic", "photonic", "acoustic", "fluidic",
    "catalytic", "enzymatic", "genomic", "epigenetic", "synaptic", "cortical",
]

MOD_POOL = [
    "gradient", "attention", "transformer", "diffusion", "kernel", "manifold",
    "lattice", "tensor", "matrix", "vector", "operator", "waveguide", "oscillator",
    "hamiltonian", "lagrangian", "entropy", "eigenvalue", "fourier", "laplace",
    "wavelet", "markov", "poisson", "gaussian", "dirichlet", "simplex", "polytope",
    "graph", "hypergraph", "spline", "filter", "encoder", "decoder", "embedding",
    "logit", "softmax", "regularizer", "optimizer", "sampler", "estimator", "bound",
    "catalyst", "polymer", "enzyme", "peptide", "receptor", "kinase", "ribosome",
    "circuit", "inverter", "amplifier", "antenna", "turbine", "actuator", "sensor",
]

HEAD_POOL = [
    "model", "network", "layer", "mechanism", "algorithm", "estimator", "transform",
    "projection", "decomposition", "factorization", "relaxation", "approximation",
    "divergence", "potential", "functional", "distribution", "process", "field",
    "resonance", "scattering", "coupling", "modulation", "feedback", "controller",
    "dynamics", "equilibrium", "stability", "convergence", "invariant", "symmetry",
    "constraint", "objective", "loss", "margin", "threshold", "criterion", "metric",
    "representation", "alignment", "quantization", "pruning", "distillation", "routing",
    "synthesis", "assay", "pathway", "cascade", "response", "oscillation", "profile",
]

DOMAIN_META = [
    ("AI / LLM", "人工智能", ["神经网络", "注意力", "表征学习", "梯度优化", "概率建模"]),
    ("CS", "计算机科学", ["数据结构", "并发控制", "编译优化", "分布式", "图算法"]),
    ("Physics", "物理学", ["量子场", "波导", "相变", "谐振腔", "热力学"]),
    ("Math", "数学", ["流形", "谱分解", "凸优化", "张量", "泛函分析"]),
    ("Biology", "生物学", ["信号通路", "蛋白激酶", "转录调控", "受体", "酶动力学"]),
    ("Chemistry", "化学化工", ["催化反应", "聚合机理", "分子轨道", "界面张力", "热解"]),
    ("Mechanical", "机械工程", ["动力学", "有限元", "转子", "阻尼器", "疲劳寿命"]),
    ("EE", "电机与电子", ["逆变器", "滤波电路", "天线阵列", "调制解调", "阻抗匹配"]),
]

ZH_SUFFIXES = [
    "模型", "机制", "算法", "算子", "网络", "分布", "变换", "控制器", "共振", "通路",
    "估计器", "投影", "分解", "正则化", "系统", "方法", "准则", "参数", "映射", "响应",
]

TW_EQUIV_MAP = {
    "网络": "網路", "优化": "最佳化", "信息": "資訊", "数据": "資料", "分布": "分佈",
    "算法": "演算法", "模型": "模型", "机制": "機制", "控制": "控制", "矩阵": "矩陣",
    "概率": "機率", "估计": "估計", "分解": "分解", "函数": "函數", "信号": "訊號",
    "电路": "電路", "滤波": "濾波", "阻尼": "阻尼", "动力学": "動力學", "系统": "系統",
}

POLYSEMY_BASES = [
    ("Kernel", "核函数", "内核"),
    ("Attention", "注意力", "注意机制"),
    ("Gradient", "梯度", "浓度梯度"),
    ("Manifold", "流形", "歧管"),
    ("Phase", "相位", "相态"),
    ("Field", "域", "场"),
]


# ---------- Windows Process Memory & Hardware Helpers ----------

class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def get_rss_mb() -> tuple[float, float]:
    """Return (current_rss_mb, peak_rss_mb) on Windows."""
    if sys.platform != "win32":
        return 0.0, 0.0
    pmc = _PROCESS_MEMORY_COUNTERS()
    pmc.cb = ctypes.sizeof(pmc)
    k32 = ctypes.windll.kernel32
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    handle = k32.GetCurrentProcess()
    fn = getattr(k32, "K32GetProcessMemoryInfo", None)
    if fn is None:
        fn = ctypes.windll.psapi.GetProcessMemoryInfo
    fn.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
    fn.restype = wintypes.BOOL
    if not fn(handle, ctypes.byref(pmc), pmc.cb):
        return 0.0, 0.0
    return round(pmc.WorkingSetSize / (1024 * 1024), 2), round(pmc.PeakWorkingSetSize / (1024 * 1024), 2)


def get_machine_info() -> dict[str, Any]:
    cpu_name = platform.processor()
    total_ram_gb = 0.0
    avail_ram_gb = 0.0
    if sys.platform == "win32":
        try:
            import winreg
            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            ) as key:
                cpu_name = str(winreg.QueryValueEx(key, "ProcessorNameString")[0]).strip()
        except Exception:
            pass
        ms = _MEMORYSTATUSEX()
        ms.dwLength = ctypes.sizeof(ms)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms)):
            total_ram_gb = round(ms.ullTotalPhys / (1024 ** 3), 2)
            avail_ram_gb = round(ms.ullAvailPhys / (1024 ** 3), 2)

    mem_conn = sqlite3.connect(":memory:")
    try:
        mem_conn.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        fts5_ok = True
    except sqlite3.OperationalError:
        fts5_ok = False
    finally:
        mem_conn.close()

    return {
        "os": platform.platform(),
        "cpu": cpu_name,
        "logicalCpus": os.cpu_count(),
        "totalRamGb": total_ram_gb,
        "availRamGb": avail_ram_gb,
        "python": platform.python_version(),
        "sqlite": sqlite3.sqlite_version,
        "fts5": fts5_ok,
        "frozen": bool(getattr(sys, "frozen", False)),
    }


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    k = (len(s) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(s[int(k)], 3)
    return round(s[f] + (s[c] - s[f]) * (k - f), 3)


def summarize_ms(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"count": 0, "p50Ms": 0.0, "p95Ms": 0.0, "maxMs": 0.0, "meanMs": 0.0}
    return {
        "count": len(values),
        "p50Ms": percentile(values, 50),
        "p95Ms": percentile(values, 95),
        "maxMs": round(max(values), 3),
        "meanMs": round(statistics.mean(values), 3),
    }


# ---------- Safety Guard ----------

def validate_data_dir(raw_dir: str, *, allow_existing_db: bool = False) -> Path:
    if not raw_dir or not raw_dir.strip():
        raise SystemExit("REFUSED: PAPERLENS_DATA_DIR must be explicitly set to an isolated temp directory.")
    data_dir = Path(raw_dir).resolve()
    for forbidden in FORBIDDEN_DIRS:
        if data_dir == forbidden or forbidden in data_dir.parents:
            raise SystemExit(f"REFUSED: PAPERLENS_DATA_DIR ({data_dir}) targets protected user/dev data ({forbidden}).")
    if data_dir == ROOT.resolve():
        raise SystemExit("REFUSED: PAPERLENS_DATA_DIR cannot be repository root.")
    db_file = data_dir / "paperlens.db"
    if not allow_existing_db and db_file.exists() and db_file.stat().st_size > 0:
        conn = sqlite3.connect(db_file)
        try:
            has_terms = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='terms'"
            ).fetchone()
            cnt = conn.execute("SELECT COUNT(*) FROM terms").fetchone()[0] if has_terms else 0
            if cnt > 0:
                raise SystemExit(f"REFUSED: {db_file} already contains {cnt} terms. Use a fresh empty directory.")
        finally:
            conn.close()
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


def clear_remote_env() -> None:
    os.environ["PAPERLENS_CATALOG_URL"] = ""
    os.environ["PAPERLENS_CATALOG_KEY"] = ""
    os.environ["PAPERLENS_AUTH_TOKEN"] = ""
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


# ---------- Subprocess Cold Bootstrap Probe ----------

def run_bootstrap_probe_worker() -> None:
    """Internal helper executed in a fresh Python process to measure cold start & RSS peak."""
    clear_remote_env()
    sys.path.insert(0, str(BACKEND_DIR))
    t0 = time.perf_counter()
    from fastapi.testclient import TestClient
    from app import main
    t_import = (time.perf_counter() - t0) * 1000.0
    t1 = time.perf_counter()
    with TestClient(main.app) as client:
        resp = client.get("/api/bootstrap", headers={"X-PaperLens-Terms-Mode": "summary"})
        body = resp.content
        status = resp.status_code
    t_total = (time.perf_counter() - t0) * 1000.0
    t_req = (time.perf_counter() - t1) * 1000.0
    payload = json.loads(body.decode("utf-8"))
    rss, peak_rss = get_rss_mb()
    print(json.dumps({
        "status": status,
        "importMs": round(t_import, 2),
        "requestMs": round(t_req, 2),
        "totalColdMs": round(t_total, 2),
        "payloadBytes": len(body),
        "termsLen": len(payload.get("terms") or []),
        "termsCount": payload.get("termsCount"),
        "rssMb": rss,
        "peakRssMb": peak_rss,
    }))


def measure_cold_bootstrap(data_dir: Path, reps: int = 5) -> dict[str, Any]:
    samples: list[dict[str, Any]] = []
    env = os.environ.copy()
    env["PAPERLENS_DATA_DIR"] = str(data_dir)
    env["PAPERLENS_CATALOG_URL"] = ""
    env["PAPERLENS_CATALOG_KEY"] = ""
    env["PAPERLENS_AUTH_TOKEN"] = ""
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    for _ in range(reps):
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(Path(__file__).resolve()), "--synthetic", "--_probe-bootstrap"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
            timeout=120,
        )
        line = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")][-1]
        samples.append(json.loads(line))
    return {
        "repetitions": reps,
        "coldTotal": summarize_ms([s["totalColdMs"] for s in samples]),
        "requestOnly": summarize_ms([s["requestMs"] for s in samples]),
        "payloadBytes": samples[-1]["payloadBytes"],
        "termsLen": samples[-1]["termsLen"],
        "termsCount": samples[-1]["termsCount"],
        "peakRssMbMax": max(s["peakRssMb"] for s in samples),
        "rssMbMedian": round(statistics.median(s["rssMb"] for s in samples), 2),
        "samples": samples,
    }


# ---------- Deterministic Synthetic Term Generator ----------

def _to_tw(zh: str) -> str:
    out = zh
    for s, t in TW_EQUIV_MAP.items():
        out = out.replace(s, t)
    return out


def generate_terms(count: int, seed: int) -> tuple[list[dict[str, Any]], dict[str, list[str]], list[dict[str, Any]]]:
    """Generate realistic multilingual synthetic terms, query pools, and pack metadata."""
    rng = random.Random(seed)
    n_packs = max(2, min(16, count // 2500 if count >= 5000 else 2))
    packs: list[dict[str, Any]] = []
    for p_idx in range(n_packs):
        dom, dom_zh, _ = DOMAIN_META[p_idx % len(DOMAIN_META)]
        packs.append({
            "id": f"pl.synth.{p_idx:02d}",
            "name": f"Synthetic {dom} Pack {p_idx:02d}",
            "category": dom.split(" ")[0].lower(),
            "domain": dom,
            "version": "1.0.0",
            "author": "PaperLens Benchmark",
            "description": f"Synthetic {dom_zh} benchmark shard ({p_idx:02d}).",
            "license": "NOASSERTION",
        })

    terms: list[dict[str, Any]] = []
    en_queries: list[str] = []
    zh_queries: list[str] = []
    alias_queries: list[str] = []
    prefix_queries: list[str] = []

    adj_n, mod_n, head_n = len(ADJ_POOL), len(MOD_POOL), len(HEAD_POOL)
    max_triples = adj_n * mod_n * head_n  # 52*54*50 = 140,400 distinct natural phrases

    # Reserve intentional polysemy entries first across distinct packs
    idx_counter = 0
    for base_en, zh_a, zh_b in POLYSEMY_BASES:
        for sense_i, zh_val in enumerate((zh_a, zh_b)):
            if idx_counter >= count:
                break
            pk = packs[sense_i % n_packs]
            terms.append({
                "id": f"syn-poly-{idx_counter:06d}",
                "termEn": base_en,
                "termZh": zh_val,
                "aliases": [f"{base_en[:3].upper()}{sense_i + 1}"],
                "briefDef": f"Synthetic polysemy sense {sense_i + 1} for {base_en}.",
                "domain": pk["domain"],
                "packId": pk["id"],
                "sharedPackId": packs[(sense_i + 1) % n_packs]["id"] if sense_i == 0 else None,
                "regionZhTw": _to_tw(zh_val),
                "strictAcronym": False,
                "userEdited": False,
                "isAcronym": False,
            })
            if len(en_queries) < 120:
                en_queries.append(base_en)
                zh_queries.append(zh_val)
                alias_queries.append(f"{base_en[:3].upper()}{sense_i + 1}")
            idx_counter += 1

    # Permutation step coprime-ish with max_triples so phrases mix domains evenly
    stride = 7919
    offset = rng.randrange(max_triples)
    while idx_counter < count:
        i = idx_counter
        pk_idx = i % n_packs
        pk = packs[pk_idx]
        dom_en, _, dom_zh_roots = DOMAIN_META[pk_idx % len(DOMAIN_META)]
        pos = (offset + i * stride) % max_triples
        layer = i // max_triples
        a_i = pos % adj_n
        m_i = (pos // adj_n) % mod_n
        h_i = (pos // (adj_n * mod_n)) % head_n

        base_phrase = f"{ADJ_POOL[a_i]} {MOD_POOL[m_i]} {HEAD_POOL[h_i]}"
        if layer == 0:
            if i % 10 == 0:
                en = " ".join(w.capitalize() for w in base_phrase.split())
            else:
                en = base_phrase
        else:
            # Realistic scientific qualifier suffixes instead of bare integers
            qual = ("alpha", "beta", "gamma", "delta", "prime", "dual", "hybrid", "order")[layer % 8]
            en = f"{base_phrase} {qual}-{layer}"

        zh_root = dom_zh_roots[m_i % len(dom_zh_roots)]
        zh_suf = ZH_SUFFIXES[h_i % len(ZH_SUFFIXES)]
        zh = f"{zh_root}{ADJ_POOL[a_i][:2].upper() if layer > 0 else ''}{zh_suf}"
        if layer > 0:
            zh = f"{zh_root}{zh_suf}{layer}型"
        elif i % 3 == 0:
            zh = f"{ADJ_POOL[a_i].capitalize()[:1]}{zh_root}{zh_suf}"
        else:
            zh = f"{zh_root}{zh_suf}"

        # Make Chinese queries distinguishable for real hits
        zh_clean = f"{dom_zh_roots[m_i % len(dom_zh_roots)]}{zh_suf}"
        if layer == 0 and i % 4 == 0:
            zh = f"{zh_clean}（{MOD_POOL[m_i][:3]}）"
        else:
            zh = f"{zh_clean}" if i % 7 == 0 else f"{zh_clean}{a_i % 9 + 1}阶"

        aliases: list[str] = []
        strict_acr = False
        is_acr = False
        if i % 10 == 0:
            acr = (
                ADJ_POOL[a_i][0]
                + MOD_POOL[m_i][0]
                + HEAD_POOL[h_i][0]
                + (f"{i % 99:02d}" if i >= 500 else "")
            ).upper()
            aliases.append(acr)
            strict_acr = True
            is_acr = True
        elif i % 3 == 0:
            parts = base_phrase.split()
            aliases.append(f"{parts[0]}-{parts[1]} {parts[2]}")

        user_edited = (i % 100 == 0) and (i < 50000)
        shared_pk = packs[(pk_idx + 1) % n_packs]["id"] if (i % 20 == 0) else None
        region_tw = _to_tw(zh) if (i % 5 == 0) else ""

        terms.append({
            "id": f"syn-{i:06d}",
            "termEn": en,
            "termZh": zh,
            "aliases": aliases,
            "briefDef": (
                f"Synthetic {dom_en} definition for {en} ({zh})."
                if (i % 2 == 0)
                else ""
            ),
            "domain": dom_en,
            "packId": pk["id"],
            "sharedPackId": shared_pk,
            "regionZhTw": region_tw,
            "strictAcronym": strict_acr,
            "userEdited": user_edited,
            "isAcronym": is_acr,
        })

        # Sample evenly distributed real query pools (150 each)
        step_sample = max(1, count // 150)
        if i % step_sample == 0:
            en_queries.append(en)
            zh_queries.append(zh)
            if aliases:
                alias_queries.append(aliases[0])
            pref = en.lower()[: min(10, len(en))]
            if len(pref) >= 4:
                prefix_queries.append(pref)
        idx_counter += 1

    # Ensure enough alias/prefix queries even at smaller scales
    if len(alias_queries) < 100:
        alias_queries.extend([t["aliases"][0] for t in terms if t["aliases"]][: 120 - len(alias_queries)])
    if len(prefix_queries) < 100:
        prefix_queries.extend([t["termEn"].lower()[:8] for t in terms[: 120 - len(prefix_queries)]])

    return terms, {
        "en_exact": en_queries[:120],
        "zh_exact": zh_queries[:120],
        "alias_exact": alias_queries[:120],
        "prefix": prefix_queries[:120],
    }, packs


def bulk_insert_synthetic(data_dir: Path, terms: list[dict[str, Any]], packs: list[dict[str, Any]]) -> dict[str, Any]:
    sys.path.insert(0, str(BACKEND_DIR))
    from app import db, term_store

    db.init_db()
    t0 = time.perf_counter()
    now_ts = "2026-12-23 12:00"
    now_d = "2026-12-23"

    with db.get_conn() as conn:
        # Remove seed demo terms so exact benchmark count matches --count
        conn.execute("DELETE FROM terms")
        conn.execute("DELETE FROM term_search_keys")
        conn.execute("DELETE FROM terms_fts")
        conn.execute("DELETE FROM term_packs")
        conn.execute("DELETE FROM term_pack_entries")
        conn.execute("DELETE FROM term_overrides")

        pack_counts: dict[str, int] = {p["id"]: 0 for p in packs}
        for t in terms:
            pack_counts[t["packId"]] += 1
            if t["sharedPackId"]:
                pack_counts[t["sharedPackId"]] += 1

        conn.executemany(
            """
            INSERT INTO term_packs (
                id, name, category, domain, version, author, description,
                source_type, source_url, registry_id, license, enabled,
                bound_collection_ids_json, term_count, installed_at, updated_at,
                legacy_license, manifest_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', '', NULL, ?, 1, '[]', ?, ?, ?, '', ?)
            """,
            [
                (
                    p["id"], p["name"], p["category"], p["domain"], p["version"],
                    p["author"], p["description"], p["license"], pack_counts[p["id"]],
                    now_ts, now_ts, json.dumps({"schemaVersion": 2, "id": p["id"], "name": p["name"], "version": p["version"]}),
                )
                for p in packs
            ],
        )

        chunk_size = 5000
        for start in range(0, len(terms), chunk_size):
            chunk = terms[start : start + chunk_size]
            term_rows = []
            entry_rows = []
            override_rows = []
            key_rows = []
            fts_rows = []

            for idx, t in enumerate(chunk):
                tid = t["id"]
                en = t["termEn"]
                zh = t["termZh"]
                aliases = t["aliases"]
                aliases_json = json.dumps(aliases, ensure_ascii=False)
                brief = t["briefDef"]
                dom = t["domain"]
                level = "enhanced" if brief else "basic"
                rlabels = [{"locale": "zh-TW", "text": t["regionZhTw"]}] if t["regionZhTw"] else []
                entry_meta: dict[str, Any] = {
                    "id": tid,
                    "entryLevel": level,
                    "conceptId": f"concept.{tid}",
                    "matching": {"wholeWord": True, **({"strictAcronym": True} if t["strictAcronym"] else {})},
                    "provenance": {
                        "translation": {"method": "source", "review": "unreviewed"},
                        "definition": {"method": "source" if brief else "none", "review": "unreviewed"},
                        **({"regionLabels": rlabels} if rlabels else {}),
                    },
                }
                ej = json.dumps(entry_meta, ensure_ascii=False)
                ts_val = f"2026-12-23 {(start + idx) % 24:02d}:{(start + idx) % 60:02d}"
                term_rows.append((
                    tid, en, aliases_json, zh, brief, "", dom, "l1", ts_val,
                    t["packId"], "Benchmark", "", 0, 0, 1 if t["userEdited"] else 0, 0,
                    json.dumps({"license": "NOASSERTION", "pack": t["packId"]}, ensure_ascii=False), ej,
                ))
                entry_rows.append((
                    t["packId"], tid, tid, "1.0.0", ej, "{}", en, zh, aliases_json, brief, "", dom, "Benchmark", "", 0, 0, now_ts,
                ))
                if t["sharedPackId"]:
                    entry_rows.append((
                        t["sharedPackId"], tid, tid, "1.0.0", ej, "{}", en, zh, aliases_json, brief, "", dom, "Benchmark", "", 0, 0, now_ts,
                    ))
                if t["userEdited"]:
                    override_rows.append((tid, en, zh, aliases_json, brief, "", dom, "Benchmark", "", 0, 0, now_ts))

                seen_k: set[tuple[str, str]] = set()
                cs = 1 if t["strictAcronym"] else 0
                for kind, raw, c_flag in (
                    ("en", en, cs),
                    ("zh", zh, 0),
                    *[("alias", al, cs) for al in aliases],
                    *[("region", rl["text"], 0) for rl in rlabels],
                ):
                    if not raw:
                        continue
                    nk = term_store.normalize_search_key(raw)
                    sig = (kind, nk)
                    if sig in seen_k:
                        continue
                    seen_k.add(sig)
                    key_rows.append((tid, kind, raw, nk, c_flag))

                fts_rows.append((
                    tid,
                    en,
                    zh if zh.casefold() != en.casefold() else "",
                    " | ".join(aliases),
                    " | ".join(rl["text"] for rl in rlabels),
                    brief,
                ))

            conn.executemany(
                """
                INSERT INTO terms (
                    id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin, updated_at,
                    pack_id, source_name, source_url, is_ai_generated, verified, user_edited, ignored,
                    source_rights, entry_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                term_rows,
            )
            conn.executemany(
                """
                INSERT OR IGNORE INTO term_pack_entries (
                    pack_id, term_id, entry_key, source_version, entry_json, source_rights,
                    base_term_en, base_term_zh, base_aliases_json, base_brief_def, base_detail_def,
                    base_domain, base_source_name, base_source_url, base_is_ai_generated, base_verified,
                    updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                entry_rows,
            )
            if override_rows:
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO term_overrides (
                        term_id, term_en, term_zh, aliases_json, brief_def, detail_def,
                        domain, source_name, source_url, verified, ignored, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    override_rows,
                )
            conn.executemany(
                "INSERT INTO term_search_keys (term_id, kind, raw_value, normalized_key, case_sensitive) VALUES (?, ?, ?, ?, ?)",
                key_rows,
            )
            conn.executemany(
                "INSERT INTO terms_fts (term_id, term_en, term_zh, aliases, region_labels, brief_def) VALUES (?, ?, ?, ?, ?, ?)",
                fts_rows,
            )
            conn.commit()

        term_store.set_state_value_in_conn(conn, "search_index_v198_done", "1")
        term_store.set_state_value_in_conn(conn, "market_v2_phase2_done", "1")
        term_store.set_state_value_in_conn(conn, "termsRevision", "1")
        conn.execute("ANALYZE")
        conn.commit()
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    db_path = data_dir / "paperlens.db"
    return {
        "insertElapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
        "dbSizeMb": round(db_path.stat().st_size / (1024 * 1024), 2),
        "insertedTerms": len(terms),
        "packs": len(packs),
        "updatedAt": now_d,
    }


def collect_explain_plans(data_dir: Path, sample_queries: dict[str, list[str]]) -> dict[str, list[str]]:
    db_path = data_dir / "paperlens.db"
    conn = sqlite3.connect(db_path)
    try:
        en_q = sample_queries["en_exact"][0].casefold()
        al_q = sample_queries["alias_exact"][0].casefold()
        pf_q = sample_queries["prefix"][0].casefold()
        fts_tok = sample_queries["en_exact"][0].split()[0].replace('"', "")
        queries = {
            "empty_browse": (
                "SELECT t.* FROM terms t ORDER BY t.updated_at DESC, t.id ASC LIMIT 26 OFFSET 0",
                (),
            ),
            "exact_en_zh": (
                "SELECT DISTINCT k.term_id FROM term_search_keys k JOIN terms t ON t.id = k.term_id "
                "WHERE k.normalized_key = ? AND k.kind IN ('en', 'zh') LIMIT 26",
                (en_q,),
            ),
            "exact_alias_region": (
                "SELECT DISTINCT k.term_id FROM term_search_keys k JOIN terms t ON t.id = k.term_id "
                "WHERE k.normalized_key = ? AND k.kind IN ('alias', 'region') LIMIT 26",
                (al_q,),
            ),
            "prefix_range": (
                "SELECT k.term_id, k.normalized_key FROM term_search_keys k JOIN terms t ON t.id = k.term_id "
                "WHERE k.normalized_key >= ? AND k.normalized_key < ? AND k.normalized_key != ? "
                "ORDER BY k.normalized_key ASC, k.term_id ASC LIMIT 200",
                (pf_q, pf_q + "\uffff", pf_q),
            ),
            "fts5_match": (
                "SELECT f.term_id FROM terms_fts f JOIN terms t ON t.id = f.term_id "
                "WHERE terms_fts MATCH ? ORDER BY bm25(terms_fts), f.term_id ASC LIMIT 26",
                (f'"{fts_tok}"*',),
            ),
        }
        plans: dict[str, list[str]] = {}
        for name, (sql, params) in queries.items():
            rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
            plans[name] = [str(r[3]) for r in rows]
        return plans
    finally:
        conn.close()


def measure_search_and_batch(sample_queries: dict[str, list[str]], term_ids: list[str]) -> dict[str, Any]:
    sys.path.insert(0, str(BACKEND_DIR))
    from fastapi.testclient import TestClient
    from app import main

    results: dict[str, Any] = {}
    with TestClient(main.app) as client:
        for category, pool in sample_queries.items():
            if not pool:
                results[category] = {"skipped": True}
                continue
            for i in range(20):
                q = pool[i % len(pool)]
                client.get("/api/terms/search", params={"q": q, "limit": 25})
            times: list[float] = []
            failures = 0
            hits = 0
            for i in range(100):
                q = pool[i % len(pool)]
                t0 = time.perf_counter()
                resp = client.get("/api/terms/search", params={"q": q, "limit": 25})
                times.append((time.perf_counter() - t0) * 1000.0)
                if resp.status_code != 200:
                    failures += 1
                else:
                    hits += len(resp.json().get("items") or [])
            results[category] = {**summarize_ms(times), "failures": failures, "avgReturnedItems": round(hits / 100.0, 2)}

        # Hover batch lookup: 100 distinct IDs per request
        batch_ids = term_ids[:100]
        for _ in range(20):
            client.post("/api/terms/batch", json={"ids": batch_ids})
        btimes: list[float] = []
        bfail = 0
        for _ in range(100):
            t0 = time.perf_counter()
            resp = client.post("/api/terms/batch", json={"ids": batch_ids})
            btimes.append((time.perf_counter() - t0) * 1000.0)
            if resp.status_code != 200 or len(resp.json().get("items") or []) != len(batch_ids):
                bfail += 1
        results["hover_batch_100"] = {**summarize_ms(btimes), "failures": bfail}

    return results


# ---------- Sharded API Install / Update / Uninstall Benchmark ----------

def measure_sharded_install(base_dir: Path, terms: list[dict[str, Any]], *, count: int) -> dict[str, Any]:
    if count >= 500000:
        return {"skipped": True, "reason": "Full API install benchmark runs at count=100000 (10 shards x 10,000) and count=10000 (2 shards x 2,000)."}
    shard_dir = base_dir.parent / f"{base_dir.name}-shard-api"
    if shard_dir.exists():
        shutil.rmtree(shard_dir)
    shard_dir.mkdir(parents=True, exist_ok=True)
    shard_count = 10 if count >= 100000 else 2
    per_shard = 10000 if count >= 100000 else 2000

    payload_code = f"""
import json, os, sys, time
from pathlib import Path
os.environ['PAPERLENS_DATA_DIR'] = r'{shard_dir}'
os.environ['PAPERLENS_CATALOG_URL'] = ''
os.environ['PAPERLENS_CATALOG_KEY'] = ''
os.environ['PAPERLENS_AUTH_TOKEN'] = ''
sys.path.insert(0, r'{BACKEND_DIR}')
from app import db
sys.path.insert(0, r'{Path(__file__).resolve().parent}')
import bench_terms

db.init_db()
db_path = Path(r'{shard_dir}') / 'paperlens.db'
size_before = db_path.stat().st_size
terms, _, _ = bench_terms.generate_terms({shard_count * per_shard}, 198)
install_times = []
t_all = time.perf_counter()
for s in range({shard_count}):
    chunk = terms[s * {per_shard} : (s + 1) * {per_shard}]
    raw_pack = {{
        'schemaVersion': 2,
        'type': 'term-pack',
        'id': f'pl.shard.test-{{s:02d}}',
        'name': f'Shard Test {{s:02d}}',
        'version': '1.0.0',
        'categories': ['cs'],
        'compatibility': {{'minAppVersion': '1.9.8'}},
        'licensing': {{'license': 'NOASSERTION'}},
        'terms': [
            {{
                'id': t['id'],
                'entryLevel': 'basic',
                'termEn': t['termEn'],
                'termZh': t['termZh'],
                'aliases': t['aliases'],
                'sources': [{{'title': 'Synthetic Benchmark'}}],
                'provenance': {{
                    'translation': {{'method': 'source', 'review': 'unreviewed', 'sourceRef': 0}},
                    'definition': {{'method': 'none', 'review': 'unreviewed'}},
                }},
            }}
            for t in chunk
        ],
    }}
    t0 = time.perf_counter()
    db.install_term_pack(raw_pack, conflict_mode='coexist', source_type='local')
    install_times.append(round((time.perf_counter() - t0) * 1000.0, 2))
total_install_ms = round((time.perf_counter() - t_all) * 1000.0, 2)
size_after_install = db_path.stat().st_size

# Single-shard update (modify 500 entries in shard 0)
upd_chunk = terms[:{per_shard}]
upd_pack = {{
    'schemaVersion': 2,
    'type': 'term-pack',
    'id': 'pl.shard.test-00',
    'name': 'Shard Test 00',
    'version': '1.0.1',
    'categories': ['cs'],
    'compatibility': {{'minAppVersion': '1.9.8'}},
    'licensing': {{'license': 'NOASSERTION'}},
    'terms': [
        {{
            'id': t['id'],
            'entryLevel': 'basic',
            'termEn': t['termEn'],
            'termZh': (t['termZh'] + '修订') if idx < 500 else t['termZh'],
            'aliases': t['aliases'],
            'sources': [{{'title': 'Synthetic Benchmark'}}],
            'provenance': {{
                'translation': {{'method': 'source', 'review': 'unreviewed', 'sourceRef': 0}},
                'definition': {{'method': 'none', 'review': 'unreviewed'}},
            }},
        }}
        for idx, t in enumerate(upd_chunk)
    ],
}}
t_upd = time.perf_counter()
db.install_term_pack(upd_pack, conflict_mode='overwrite_pack_only', source_type='local')
update_ms = round((time.perf_counter() - t_upd) * 1000.0, 2)

# Uninstall shard 0
t_del = time.perf_counter()
db.uninstall_term_pack('pl.shard.test-00')
uninstall_ms = round((time.perf_counter() - t_del) * 1000.0, 2)
rss, peak_rss = bench_terms.get_rss_mb()

print(json.dumps({{
    'shards': {shard_count},
    'termsPerShard': {per_shard},
    'totalTermsInstalled': {shard_count * per_shard},
    'totalInstallMs': total_install_ms,
    'perShardInstallMs': install_times,
    'singleShardUpdate500ChangedMs': update_ms,
    'singleShardUninstallMs': uninstall_ms,
    'dbSizeBeforeMb': round(size_before / (1024 * 1024), 2),
    'dbSizeAfterInstallMb': round(size_after_install / (1024 * 1024), 2),
    'dbSizeDeltaMb': round((size_after_install - size_before) / (1024 * 1024), 2),
    'rssMb': rss,
    'peakRssMb': peak_rss,
}}))
"""
    try:
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", "-c", payload_code],
            capture_output=True,
            text=True,
            check=True,
            timeout=600,
        )
        line = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")][-1]
        return json.loads(line)
    finally:
        shutil.rmtree(shard_dir, ignore_errors=True)


# ---------- Synthetic PDF Matching (Aho-Corasick vs Legacy) ----------

def make_synthetic_pages(num_pages: int, injected_terms: list[str]) -> list[list[Any]]:
    sys.path.insert(0, str(BACKEND_DIR))
    from app.services.pdf_parser import WordBox

    filler = [
        "we", "observe", "that", "modern", "experimental", "systems", "evaluate",
        "the", "proposed", "framework", "under", "standard", "conditions", "with",
        "consistent", "behavior", "across", "multiple", "datasets", "and", "metrics",
    ]
    headings = ["Abstract", "1 Introduction", "2 Method", "3 Experiments", "4 Discussion", "5 Conclusion"]
    pages: list[list[WordBox]] = []
    t_idx = 0
    for p in range(num_pages):
        words: list[WordBox] = []
        line_no = 0
        if p < len(headings):
            for wi, tok in enumerate(headings[p].split()):
                words.append(WordBox(text=tok, nx0=0.1 + wi * 0.08, ny0=0.08, nx1=0.17 + wi * 0.08, ny1=0.10, block_no=0, line_no=line_no))
            line_no += 1
        # ~320 words per page, injecting known terms every ~18 words
        for ln in range(28):
            x = 0.1
            y = 0.12 + ln * 0.028
            for wpos in range(11):
                if wpos == 4 and injected_terms:
                    phrase_words = injected_terms[t_idx % len(injected_terms)].split()
                    t_idx += 1
                    for pw in phrase_words:
                        words.append(WordBox(text=pw, nx0=min(x, 0.85), ny0=y, nx1=min(x + 0.055, 0.92), ny1=y + 0.018, block_no=1, line_no=line_no))
                        x += 0.06
                else:
                    tok = filler[(p * 37 + ln * 13 + wpos) % len(filler)]
                    words.append(WordBox(text=tok, nx0=min(x, 0.85), ny0=y, nx1=min(x + 0.05, 0.92), ny1=y + 0.018, block_no=1, line_no=line_no))
                    x += 0.055
            line_no += 1
        pages.append(words)
    return pages


def measure_pdf_matching(terms: list[dict[str, Any]], *, full_count: int) -> dict[str, Any]:
    sys.path.insert(0, str(BACKEND_DIR))
    from app.services import term_matcher
    from app import db

    # Parity set (1,000 terms) comparing Aho-Corasick vs legacy regex identically
    parity_pool = [
        {
            "id": t["id"],
            "termEn": t["termEn"],
            "termZh": t["termZh"],
            "aliases": t["aliases"],
            "domain": t["domain"],
            "matching": {"wholeWord": True, **({"strictAcronym": True} if t["strictAcronym"] else {})},
        }
        for t in terms[:1000]
    ]
    # Aho-only larger scoped pool (5,000 or 10,000)
    aho_pool_size = min(len(terms), 10000 if full_count <= 10000 else 5000)
    aho_pool = [
        {
            "id": t["id"],
            "termEn": t["termEn"],
            "termZh": t["termZh"],
            "aliases": t["aliases"],
            "domain": t["domain"],
            "matching": {"wholeWord": True, **({"strictAcronym": True} if t["strictAcronym"] else {})},
        }
        for t in terms[:aho_pool_size]
    ]
    injected = [t["termEn"] for t in parity_pool[::20]]
    out: dict[str, Any] = {"parityPoolSize": len(parity_pool), "ahoScaledPoolSize": len(aho_pool), "pages": {}}

    for num_pages in (10, 30, 100):
        pages = make_synthetic_pages(num_pages, injected)

        t0 = time.perf_counter()
        occ_aho, _ = term_matcher.match_pdf_pages(pages, parity_pool, engine="aho")
        t_aho_1k = (time.perf_counter() - t0) * 1000.0

        t1 = time.perf_counter()
        occ_leg, _ = term_matcher.match_pdf_pages(pages, parity_pool, engine="legacy")
        t_leg_1k = (time.perf_counter() - t1) * 1000.0

        sig_aho = {(o["pageNum"], o["termId"], o["surfaceText"], json.dumps(o["bboxes"])) for o in occ_aho}
        sig_leg = {(o["pageNum"], o["termId"], o["surfaceText"], json.dumps(o["bboxes"])) for o in occ_leg}

        t2 = time.perf_counter()
        occ_scaled, _ = term_matcher.match_pdf_pages(pages, aho_pool, engine="aho")
        t_aho_scaled = (time.perf_counter() - t2) * 1000.0

        # Also measure paper_word_cache serialization/deserialization hit
        raw_blob = json.dumps(
            [[[w.text, w.nx0, w.ny0, w.nx1, w.ny1, w.block_no, w.line_no] for w in pg] for pg in pages],
            separators=(",", ":"),
        ).encode("utf-8")
        t3 = time.perf_counter()
        compressed = zlib.compress(raw_blob, level=1)
        restored = json.loads(zlib.decompress(compressed).decode("utf-8"))
        cache_rt_ms = (time.perf_counter() - t3) * 1000.0

        out["pages"][str(num_pages)] = {
            "parityMatchCount": len(occ_aho),
            "parityExactEqual": sig_aho == sig_leg,
            "aho1kMs": round(t_aho_1k, 2),
            "legacy1kMs": round(t_leg_1k, 2),
            "ahoScaledMs": round(t_aho_scaled, 2),
            "ahoScaledMatches": len(occ_scaled),
            "wordCacheRoundtripMs": round(cache_rt_ms, 2),
            "wordCacheCompressedKb": round(len(compressed) / 1024.0, 1),
            "wordCachePagesOk": len(restored) == num_pages,
        }

    return out


# ---------- Report Rendering ----------

def render_markdown(report: dict[str, Any]) -> str:
    m = report["machine"]
    lines = [
        f"# PaperLens v1.9.8 Synthetic Benchmark ({report['count']:,} terms)",
        "",
        f"- Seed: `{report['seed']}` | Synthetic only: `true` | Remote calls: `0`",
        f"- Hardware: `{m['cpu']}` ({m['logicalCpus']} threads), `{m['totalRamGb']} GiB` RAM, `{m['os']}`",
        f"- Runtime: Python `{m['python']}`, SQLite `{m['sqlite']}` (FTS5 `{m['fts5']}`), frozen=`{m['frozen']}`",
        f"- DB Size: `{report['insert']['dbSizeMb']} MiB` (prep `{report['insert']['insertElapsedMs']} ms`)",
        "",
        "## Cold Startup & Summary Bootstrap (5 runs)",
        f"- 0-term baseline cold total p50/p95/max: `{report['bootstrapEmpty']['coldTotal']['p50Ms']} / {report['bootstrapEmpty']['coldTotal']['p95Ms']} / {report['bootstrapEmpty']['coldTotal']['maxMs']} ms`, payload `{report['bootstrapEmpty']['payloadBytes']} B`, peak RSS `{report['bootstrapEmpty']['peakRssMbMax']} MiB`",
        f"- {report['count']:,}-term cold total p50/p95/max: `{report['bootstrapLoaded']['coldTotal']['p50Ms']} / {report['bootstrapLoaded']['coldTotal']['p95Ms']} / {report['bootstrapLoaded']['coldTotal']['maxMs']} ms`, payload `{report['bootstrapLoaded']['payloadBytes']} B`, `termsLen={report['bootstrapLoaded']['termsLen']}`, `termsCount={report['bootstrapLoaded']['termsCount']}`, peak RSS `{report['bootstrapLoaded']['peakRssMbMax']} MiB`",
        "",
        "## Search & Hover Batch Latency (20 warmup + 100 measured)",
        "| Workload | p50 (ms) | p95 (ms) | max (ms) | failures | avg items |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name, s in report["latency"].items():
        if s.get("skipped"):
            continue
        lines.append(
            f"| `{name}` | {s['p50Ms']} | {s['p95Ms']} | {s['maxMs']} | {s['failures']} | {s.get('avgReturnedItems', '—')} |"
        )
    lines.extend(["", "## EXPLAIN QUERY PLAN"])
    for name, steps in report["explainPlans"].items():
        lines.append(f"- `{name}`: " + " | ".join(steps))
    lines.extend(["", "## Synthetic PDF Matching (Aho-Corasick vs Legacy Regex)"])
    lines.append("| Pages | Aho 1k (ms) | Legacy 1k (ms) | Exact Equal | Aho Scaled (ms) | Word Cache RT (ms) |")
    lines.append("|---|---:|---:|---|---:|---:|")
    for p, pm in report["pdfMatching"]["pages"].items():
        lines.append(
            f"| {p} | {pm['aho1kMs']} | {pm['legacy1kMs']} | {pm['parityExactEqual']} | {pm['ahoScaledMs']} ({report['pdfMatching']['ahoScaledPoolSize']} terms) | {pm['wordCacheRoundtripMs']} |"
        )
    sh = report["shardedInstall"]
    lines.extend(["", "## Sharded API Install / Update / Uninstall"])
    if sh.get("skipped"):
        lines.append(f"- Skipped: {sh['reason']}")
    else:
        lines.append(
            f"- {sh['shards']} shards x {sh['termsPerShard']:,} = {sh['totalTermsInstalled']:,} terms: "
            f"install `{sh['totalInstallMs']} ms`, update(500 changed) `{sh['singleShardUpdate500ChangedMs']} ms`, "
            f"uninstall(1 shard) `{sh['singleShardUninstallMs']} ms`, DB delta `{sh['dbSizeDeltaMb']} MiB`, peak RSS `{sh['peakRssMb']} MiB`"
        )
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Synthetic terminology benchmark (no user data, no network).")
    parser.add_argument("--synthetic", action="store_true", help="Required flag confirming synthetic-only execution.")
    parser.add_argument("--seed", type=int, default=198)
    parser.add_argument("--count", type=int, default=10000)
    parser.add_argument("--out", type=str, default="")
    parser.add_argument("--_probe-bootstrap", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    if not args.synthetic:
        raise SystemExit("REFUSED: --synthetic is required. Real user databases are never benchmarked.")

    if args._probe_bootstrap:
        run_bootstrap_probe_worker()
        return 0

    if not args.out:
        raise SystemExit("--out <dir> is required.")
    if args.count < 100 or args.count > 1_000_000:
        raise SystemExit("--count must be between 100 and 1,000,000.")

    clear_remote_env()
    data_dir = validate_data_dir(os.environ.get("PAPERLENS_DATA_DIR", ""))
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Measure 0-term baseline cold start (initializes empty DB)
    bootstrap_empty = measure_cold_bootstrap(data_dir, reps=5)

    # 2. Generate & bulk load synthetic dataset
    terms, sample_queries, packs = generate_terms(args.count, args.seed)
    insert_stats = bulk_insert_synthetic(data_dir, terms, packs)

    # 3. Measure loaded cold start & summary bootstrap
    bootstrap_loaded = measure_cold_bootstrap(data_dir, reps=5)

    # 4. EXPLAIN QUERY PLAN
    plans = collect_explain_plans(data_dir, sample_queries)

    # 5. Latency benchmarks (search + hover batch 100)
    term_ids = [t["id"] for t in terms[:200]]
    latency = measure_search_and_batch(sample_queries, term_ids)

    # 6. Synthetic PDF matching (Aho vs Legacy + word cache roundtrip)
    pdf_stats = measure_pdf_matching(terms, full_count=args.count)

    # 7. Actual sharded API install/update/uninstall (separate temp dir)
    shard_stats = measure_sharded_install(data_dir, terms, count=args.count)

    rss_now, rss_peak = get_rss_mb()
    report = {
        "schemaVersion": 1,
        "seed": args.seed,
        "count": args.count,
        "syntheticOnly": True,
        "remoteCalls": 0,
        "machine": get_machine_info(),
        "processRssMb": rss_now,
        "processPeakRssMb": rss_peak,
        "insert": insert_stats,
        "bootstrapEmpty": bootstrap_empty,
        "bootstrapLoaded": bootstrap_loaded,
        "explainPlans": plans,
        "latency": latency,
        "pdfMatching": pdf_stats,
        "shardedInstall": shard_stats,
    }

    (out_dir / "benchmark.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (out_dir / "benchmark.md").write_text(render_markdown(report), encoding="utf-8")
    print(f"BENCH OK count={args.count} db={insert_stats['dbSizeMb']}MiB "
          f"en_p95={latency['en_exact']['p95Ms']}ms zh_p95={latency['zh_exact']['p95Ms']}ms "
          f"alias_p95={latency['alias_exact']['p95Ms']}ms prefix_p95={latency['prefix']['p95Ms']}ms "
          f"batch100_p95={latency['hover_batch_100']['p95Ms']}ms "
          f"boot_bytes={bootstrap_loaded['payloadBytes']}B peak_rss={bootstrap_loaded['peakRssMbMax']}MiB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
