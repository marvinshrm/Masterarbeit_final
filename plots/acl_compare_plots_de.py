"""
acl_compare_plots_de.py

Nutzung (PowerShell-Beispiel):
  python .\acl_compare_plots_de.py ^
    --ndjson .\out\openfga.ndjson --summary .\out\openfga.summary.json --label OpenFGA ^
    --ndjson .\out\permify.ndjson --summary .\out\permify.summary.json --label Permify ^
    --ndjson .\out\spicedb.ndjson --summary .\out\spicedb.summary.json --label SpiceDB ^
    --outdir .\figs --concurrency_ref 64 --error_threshold 0.02

Hinweise:
- Erwartet NDJSON (eine JSON-Zeile pro Request) und eine Summary-JSON mit "results"/"summaries".
- Erzeugt PNGs in --outdir.
- Verwendet ausschließlich matplotlib (kein seaborn); ein Plot pro Figure; keine Farbvorgaben.
"""

import argparse, json, os
import matplotlib
matplotlib.use("Agg")  # headless
import matplotlib.pyplot as plt


# Größere Schriftarten (dezent)
plt.rcParams.update({
    "font.size": 14,
    "axes.titlesize": 18,
    "axes.labelsize": 15,
    "xtick.labelsize": 12,
    "ytick.labelsize": 12,
    "legend.fontsize": 12,
})


def read_ndjson(path):
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except Exception:
                pass
    return rows

def read_summary(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

def safeget(d, *keys, default=None):
    cur = d
    for k in keys:
        if isinstance(cur, dict) and k in cur:
            cur = cur[k]
        else:
            return default
    return cur


def figure(title, xlabel, ylabel):
    fig = plt.figure()
    ax = fig.gca()
    ax.set_title(title)
    ax.set_xlabel(xlabel)
    ax.set_ylabel(ylabel)
    return fig, ax


def group_by_phase(summary):
    results = summary.get("results") or summary.get("summaries") or []
    out = []
    for r in results:
        d = {
            "name": r.get("name"),
            "target": r.get("target"),
            "concurrency": r.get("concurrency"),
            "durationSec": r.get("durationSec"),
            "requests": r.get("requests"),
            "ok": r.get("ok"),
            "fail": r.get("fail"),
            "rps": r.get("rps"),
            "errorRate": r.get("errorRate"),
            "assertionMismatches": r.get("assertionMismatches"),
            "mismatchRate": r.get("mismatchRate"),
            "p50": safeget(r, "latencyMs", "p50"),
            "p95": safeget(r, "latencyMs", "p95"),
            "p99": safeget(r, "latencyMs", "p99"),
            "p999": safeget(r, "latencyMs", "p999"),
        }
        out.append(d)
    out = [x for x in out if x.get("concurrency") is not None]
    out.sort(key=lambda x: (x["concurrency"], x.get("name") or ""))
    return out

def capacity_point(phases, error_threshold=0.02, mismatch_threshold=0.0):
    ok = [p for p in phases if (p.get("errorRate") or 0) <= error_threshold and (p.get("mismatchRate") or 0) <= mismatch_threshold]
    if not ok:
        return None
    return max(ok, key=lambda p: p["concurrency"])


def plot_throughput_vs_concurrency(datasets, outdir):
    fig, ax = figure("Durchsatz vs. Parallelität", "Parallelität", "Anfragen/s")
    for label, phases in datasets:
        xs = [p["concurrency"] for p in phases]
        ys = [p["rps"] for p in phases]
        ax.plot(xs, ys, marker="o", linewidth=2, label=label)
    ax.legend()
    fig.savefig(os.path.join(outdir, "durchsatz_vs_parallelitaet.png"), bbox_inches="tight")
    plt.close(fig)

def plot_error_mismatch_vs_concurrency(datasets, outdir):
    fig, ax = figure("Fehler-/Mismatch-Rate vs. Parallelität", "Parallelität", "Rate")
    for label, phases in datasets:
        xs = [p["concurrency"] for p in phases]
        errs = [p.get("errorRate") or 0 for p in phases]
        mism = [p.get("mismatchRate") or 0 for p in phases]
        ax.plot(xs, errs, marker="o", linewidth=2, label=f"{label} Fehlerrate")
        ax.plot(xs, mism, marker="x", linewidth=2, label=f"{label} Mismatch-Rate")
    ax.legend()
    fig.savefig(os.path.join(outdir, "fehler_mismatch_vs_parallelitaet.png"), bbox_inches="tight")
    plt.close(fig)

def plot_latency_percentiles_vs_concurrency(datasets, outdir):
    for q, key in [(50,"p50"), (95,"p95"), (99,"p99")]:
        fig, ax = figure(f"p{q}-Latenz vs. Parallelität", "Parallelität", "Latenz (ms)")
        for label, phases in datasets:
            xs = [p["concurrency"] for p in phases]
            ys = [p.get(key) for p in phases]
            ax.plot(xs, ys, marker="o", linewidth=2, label=label)
        ax.legend()
        fig.savefig(os.path.join(outdir, f"p{q}_latenz_vs_parallelitaet.png"), bbox_inches="tight")
        plt.close(fig)

def plot_tail_amplification_vs_concurrency(datasets, outdir):
    fig, ax = figure("Tail-Verstärkung (p99/p50) vs. Parallelität", "Parallelität", "p99/p50")
    for label, phases in datasets:
        xs = [p["concurrency"] for p in phases]
        ys = []
        for p in phases:
            p50 = p.get("p50") or 0.00001
            p99 = p.get("p99") or 0
            ys.append((p99 / p50) if p50 else None)
        ax.plot(xs, ys, marker="o", linewidth=2, label=label)
    ax.legend()
    fig.savefig(os.path.join(outdir, "tail_verstaerkung_vs_parallelitaet.png"), bbox_inches="tight")
    plt.close(fig)

def plot_cdf_at_concurrency(ndjson_by_label, outdir, concurrency_ref):
    import numpy as np
    fig, ax = figure(f"Latenz-CDF bei Parallelität={concurrency_ref}", "Latenz (ms)", "CDF")
    for label, rows in ndjson_by_label:
        lats = [r.get("latencyMs") for r in rows if r.get("conc") == concurrency_ref and isinstance(r.get("latencyMs"), (int,float))]
        if not lats:
            continue
        lats = np.array(sorted(lats))
        xs = lats
        ys = np.linspace(0, 1, num=len(lats), endpoint=True)
        ax.set_xscale("log")
        ax.plot(xs, ys, linewidth=2, label=label)
    ax.legend()
    fig.savefig(os.path.join(outdir, f"cdf_latenz_c{concurrency_ref}.png"), bbox_inches="tight")
    plt.close(fig)

def plot_capacity_markers(datasets, outdir, error_threshold):
    fig, ax = figure(f"Kapazität vs. Parallelität (Fehler ≤ {int(error_threshold*100)}%)", "Parallelität", "Anfragen/s")
    for label, phases in datasets:
        xs = [p["concurrency"] for p in phases]
        ys = [p["rps"] for p in phases]
        ax.plot(xs, ys, marker="o", linewidth=2, label=label)
        cap = capacity_point(phases, error_threshold=error_threshold, mismatch_threshold=0.0)
        if cap:
            ax.scatter([cap["concurrency"]], [cap["rps"]], s=70, marker="D")
            ax.text(cap["concurrency"], cap["rps"], f" {label} Kap@{cap['concurrency']}", va="bottom")
    ax.legend()
    fig.savefig(os.path.join(outdir, "kapazitaet_marker.png"), bbox_inches="tight")
    plt.close(fig)


def main():
    import argparse, os
    ap = argparse.ArgumentParser()
    ap.add_argument("--ndjson", action="append", default=[], help="Pfad zu NDJSON (mehrfach nutzbar, Reihenfolge = Labels).")
    ap.add_argument("--summary", action="append", default=[], help="Pfad zu Summary-JSON (mehrfach, Reihenfolge = Labels).")
    ap.add_argument("--label", action="append", default=[], help="Label für Engine (z. B. OpenFGA). Mehrfach.")
    ap.add_argument("--outdir", default="figs", help="Zielordner für PNGs.")
    ap.add_argument("--concurrency_ref", type=int, default=64, help="Referenz-Parallelität für CDF.")
    ap.add_argument("--error_threshold", type=float, default=0.02, help="Fehlerschwelle für Kapazitätsmarke.")
    args = ap.parse_args()

    if not (len(args.ndjson) == len(args.summary) == len(args.label) and len(args.ndjson) >= 1):
        raise SystemExit("Bitte gleiche Anzahl an --ndjson, --summary, --label angeben.")

    os.makedirs(args.outdir, exist_ok=True)

    datasets_summary = []
    ndjson_by_label = []

    for nd, sj, lb in zip(args.ndjson, args.summary, args.label):
        rows = read_ndjson(nd)
        summ = read_summary(sj)
        phases = group_by_phase(summ)
        datasets_summary.append((lb, phases))
        ndjson_by_label.append((lb, rows))

    # Kernplots
    plot_throughput_vs_concurrency(datasets_summary, args.outdir)
    plot_error_mismatch_vs_concurrency(datasets_summary, args.outdir)
    plot_latency_percentiles_vs_concurrency(datasets_summary, args.outdir)
    plot_tail_amplification_vs_concurrency(datasets_summary, args.outdir)
    plot_cdf_at_concurrency(ndjson_by_label, args.outdir, args.concurrency_ref)
    plot_capacity_markers(datasets_summary, args.outdir, args.error_threshold)

    print(f"Grafiken gespeichert in {args.outdir}")


if __name__ == "__main__":
    main()
