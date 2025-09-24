import argparse, json, os, math
import matplotlib
matplotlib.use("Agg")  # headless-safe
import matplotlib.pyplot as plt

plt.rcParams.update({
    "font.size": 14,
    "axes.titlesize": 18,
    "axes.labelsize": 15,
    "xtick.labelsize": 12,
    "ytick.labelsize": 12,
    "legend.fontsize": 12,
})

def read_summary(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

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

def get_summaries(summary_json):
    return summary_json.get("summaries") or summary_json.get("results") or []

def ensure_outdir(path):
    os.makedirs(path, exist_ok=True)

def bar_plot(labels, values, title, xlabel, ylabel, outpath):
    fig = plt.figure()
    ax = fig.gca()
    ax.set_title(title)
    ax.set_xlabel(xlabel)
    ax.set_ylabel(ylabel)
    ax.bar(range(len(labels)), values)
    ax.set_xticks(range(len(labels)))
    ax.set_xticklabels(labels, rotation=0)
    fig.savefig(outpath, bbox_inches="tight")
    plt.close(fig)

def grouped_bar_plot(series_dict, title, xlabel, ylabel, outpath):
    labels = None
    for _, (lab, _) in series_dict.items():
        labels = lab
        break
    if labels is None:
        return
    n = len(labels)
    m = len(series_dict)
    width = 0.8 / max(1, m)
    xs = list(range(n))

    fig = plt.figure()
    ax = fig.gca()
    ax.set_title(title)
    ax.set_xlabel(xlabel)
    ax.set_ylabel(ylabel)

    for i, (name, (lab, vals)) in enumerate(series_dict.items()):
        offset = (i - (m-1)/2) * width
        ax.bar([x + offset for x in xs], vals, width=width, label=name)

    ax.set_xticks(xs)
    ax.set_xticklabels(labels, rotation=0)
    ax.legend()
    fig.savefig(outpath, bbox_inches="tight")
    plt.close(fig)

def build_cdf(data):
    if not data:
        return [], []
    data = sorted(data)
    n = len(data)
    xs = data
    ys = [i/(n-1) if n > 1 else 1.0 for i in range(n)]
    return xs, ys

def plot_cdf_by_target(rows, outdir):
    buckets = {}
    for r in rows:
        tgt = r.get("target") or r.get("engine") or r.get("backend")
        lat = r.get("latencyMs") or r.get("latency_ms") or r.get("latency")
        if tgt is None or not isinstance(lat, (int,float)):
            continue
        buckets.setdefault(tgt, []).append(lat)

    for tgt, lats in buckets.items():
        xs, ys = build_cdf(lats)
        if not xs:
            continue
        fig = plt.figure()
        ax = fig.gca()
        ax.set_title(f"Latenz-CDF (Writes) – {tgt}")
        ax.set_xlabel("Latenz (ms)")
        ax.set_ylabel("CDF")
        ax.plot(xs, ys)
        fig.savefig(os.path.join(outdir, f"cdf_writes_{tgt}.png"), bbox_inches="tight")
        plt.close(fig)

def main():
    ap = argparse.ArgumentParser(description="Vergleich Plotter für Write-Workload (Relationship-Tuples) – SpiceDB, Permify, OpenFGA.")
    ap.add_argument("--summary", default="./summary-relation_write_all.json", help="Pfad zur Summary-JSON.")
    ap.add_argument("--ndjson", default="./relations_write_all.ndjson", help="Pfad zur NDJSON-Rohdaten-Datei.")
    ap.add_argument("--outdir", default="./figs_writes", help="Zielordner für Grafiken.")
    args = ap.parse_args()

    ensure_outdir(args.outdir)

    summ = get_summaries(read_summary(args.summary))
    rows = read_ndjson(args.ndjson)

    labels = [s.get("target") for s in summ]
    rps = [s.get("rps") for s in summ]
    bar_plot(labels, rps, "Durchsatz (Writes) – Anfragen/s", "System", "Anfragen/s",
             os.path.join(args.outdir, "writes_throughput_rps.png"))

    err = []
    for s in summ:
        req = s.get("requests") or 0
        fail = s.get("fail") or 0
        err.append((fail / req) if req else 0.0)
    bar_plot(labels, err, "Fehlerrate (Writes)", "System", "Fehlerrate",
             os.path.join(args.outdir, "writes_error_rate.png"))

    p50 = [(s.get("latencyMs") or {}).get("p50") for s in summ]
    p95 = [(s.get("latencyMs") or {}).get("p95") for s in summ]
    p99 = [(s.get("latencyMs") or {}).get("p99") for s in summ]
    series = {"p50": (labels, p50), "p95": (labels, p95), "p99": (labels, p99)}
    grouped_bar_plot(series, "Perzentil-Latenzen (Writes)", "System", "Latenz (ms)",
                     os.path.join(args.outdir, "writes_percentiles.png"))

    plot_cdf_by_target(rows, args.outdir)
    print(f"Fertig. Grafiken gespeichert in: {args.outdir}")

if __name__ == "__main__":
    main()
