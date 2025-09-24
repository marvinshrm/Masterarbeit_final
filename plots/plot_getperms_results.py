import json
import os
import argparse
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

plt.rcParams.update({
    "font.size": 14,
    "axes.titlesize": 16,
    "axes.labelsize": 14,
    "xtick.labelsize": 12,
    "ytick.labelsize": 12,
    "legend.fontsize": 12,
})

USERS = ["bench_user1", "bench_user2", "bench_user3", "bench_user4"]

def load_summary(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

def collect_data(files):
    data = {}
    for system, path in files.items():
        summary = load_summary(path)
        metrics = summary.get("metrics", {})
        data[system] = {
            u: {
                "latency": metrics.get(u, {}).get("latencyMs", None),
                "count": metrics.get(u, {}).get("count", None),
            }
            for u in USERS
        }
    return data

def plot_metric(data, metric, ylabel, outpath):
    systems = list(data.keys())
    x = np.arange(len(USERS))  # positions per user
    width = 0.25

    fig, ax = plt.subplots(figsize=(10, 6))

    for i, sys in enumerate(systems):
        vals = [data[sys][u][metric] for u in USERS]
        ax.bar(x + i*width, vals, width, label=sys)

    ax.set_xticks(x + width)
    ax.set_xticklabels([u.replace("bench_", "") for u in USERS])
    ax.set_ylabel(ylabel)
    ax.set_title(f"{ylabel} je User und System")
    ax.legend(title="System")
    fig.tight_layout()

    os.makedirs(os.path.dirname(outpath) or ".", exist_ok=True)
    fig.savefig(outpath, bbox_inches="tight")
    plt.close(fig)

def main():
    ap = argparse.ArgumentParser(description="Plot benchmark summaries for getPermissionsForUser")
    ap.add_argument("--openfga", required=True, help="openfga.summary.json")
    ap.add_argument("--spicedb", required=True, help="spicedb.summary.json")
    ap.add_argument("--permify", required=True, help="permify.summary.json")
    ap.add_argument("--outdir", default="plots", help="Output directory for PNGs")
    args = ap.parse_args()

    files = {
        "OpenFGA": args.openfga,
        "SpiceDB": args.spicedb,
        "Permify": args.permify,
    }

    data = collect_data(files)

    plot_metric(data, "latency", "Latenz (ms)", os.path.join(args.outdir, "latency_per_user.png"))
    plot_metric(data, "count", "Gefundene Berechtigungen", os.path.join(args.outdir, "count_per_user.png"))

if __name__ == "__main__":
    main()
