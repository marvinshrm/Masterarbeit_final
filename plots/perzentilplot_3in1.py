import argparse, json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec

# Larger fonts
plt.rcParams.update({
    "font.size": 16,
    "axes.titlesize": 20,
    "axes.labelsize": 18,
    "xtick.labelsize": 13,
    "ytick.labelsize": 13,
    "legend.fontsize": 13,
})

PCTS = ["p50", "p95", "p99"]

def read_summary(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

def group_by_phase(summary):
    results = summary.get("results") or summary.get("summaries") or []
    rows = []
    for r in results:
        lat = r.get("latencyMs") or {}
        rows.append({
            "name": r.get("name"),
            "concurrency": r.get("concurrency"),
            "p50": lat.get("p50"),
            "p95": lat.get("p95"),
            "p99": lat.get("p99"),
        })
    return rows

def pick_phase(rows, ref):
    exact = [r for r in rows if r.get("concurrency") == ref]
    if exact:
        return exact[0]
    if not rows:
        return None
    return min(rows, key=lambda r: abs((r.get("concurrency") or 0) - ref))

def extract_values(phases, refs):
    # Return list of lists: per percentile (p50,p95,p99) a list of values in refs order.
    out = []
    for pct in PCTS:
        vals = []
        for ref in refs:
            ph = pick_phase(phases, ref)
            vals.append(ph.get(pct) if ph else None)
        out.append(vals)
    return out  # [[p50@refs...],[p95@refs...],[p99@refs...]]

def plot_subplot(ax, title, phases, refs):
    # Categories = p50/p95/p99; within each, one bar per ref
    x = list(range(len(PCTS)))
    group_width = 0.8
    bar_w = group_width / max(1, len(refs))
    offsets = [(i - (len(refs)-1)/2) * bar_w for i in range(len(refs))]

    vals_per_pct = extract_values(phases, refs)

    for i, ref in enumerate(refs):
        vals = [vals_per_pct[pci][i] for pci in range(len(PCTS))]
        ax.bar([xi + offsets[i] for xi in x], vals, width=bar_w, label=f"Parallelität={ref}")

    ax.set_title(title)
    ax.set_xlabel("Perzentil")
    ax.set_xticks(x)
    ax.set_xticklabels(PCTS)
    ax.set_ylabel("Latenz (ms)")

def main():
    ap = argparse.ArgumentParser(
        description="Eine Figure mit 3 Subplots (2 oben nebeneinander, 1 unten über volle Breite); eigene y-Skalen."
    )
    ap.add_argument("--openfga_summary", required=True, help="Summary-JSON OpenFGA")
    ap.add_argument("--spicedb_summary", required=True, help="Summary-JSON SpiceDB")
    ap.add_argument("--permify_summary", required=True, help="Summary-JSON Permify")
    ap.add_argument("--concurrency_refs", nargs="+", type=int, required=True, help="z. B. 64 128 256")
    ap.add_argument("--out", required=True, help="Zielbild (PNG)")
    args = ap.parse_args()

    # Load data
    ofga = group_by_phase(read_summary(args.openfga_summary))
    spdb = group_by_phase(read_summary(args.spicedb_summary))
    perm = group_by_phase(read_summary(args.permify_summary))

    fig = plt.figure(figsize=(16, 10))
    # 2x4 grid für präzise Platzierung
    gs = GridSpec(2, 4, figure=fig, height_ratios=[1, 1.05], wspace=0.5, hspace=0.35)

    # Subplots
    ax1 = fig.add_subplot(gs[0, 0:2])   # oben links (2 Spalten breit)
    ax2 = fig.add_subplot(gs[0, 2:4])   # oben rechts (2 Spalten breit)
    ax3 = fig.add_subplot(gs[1, 1:3])   # unten mittig (2 Spalten breit)

    plot_subplot(ax1, "OpenFGA: Perzentil-Latenzen", ofga, args.concurrency_refs)
    plot_subplot(ax2, "SpiceDB: Perzentil-Latenzen", spdb, args.concurrency_refs)
    plot_subplot(ax3, "Permify: Perzentil-Latenzen", perm, args.concurrency_refs)

    # Figure-Title sehr weit oben
    fig.suptitle(
        "p50/p95/p99 je System und Parallelität (eigene Skala pro Subplot)",
        y=0.975, fontsize=20
    )

    # Eine gemeinsame Legende zentriert im Kopfbereich (zwischen Title und Plots)
    handles, labels = ax3.get_legend_handles_labels()
    fig.legend(
        handles, labels,
        loc="upper center",
        ncol=min(6, len(args.concurrency_refs)),
        bbox_to_anchor=(0.5, 0.90),          # Höhe der Legende im Kopfbereich
        bbox_transform=fig.transFigure,      # Figure-Koordinaten!
        frameon=False
    )

    # Viel Platz oben für Title + Legende reservieren
    # (rect: [left, bottom, right, top] – top < 1.0 lässt oben Luft)
    fig.tight_layout(rect=[0, 0, 1, 0.76])

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    fig.savefig(args.out, bbox_inches="tight")
    plt.close(fig)

if __name__ == "__main__":
    main()
