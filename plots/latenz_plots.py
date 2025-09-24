#!/usr/bin/env python3
"""
generate.py - Erzeugt hochwertige Vergleichsdiagramme (Deutsch) aus einer Loadtest-Zusammenfassung.

Eingabe:
  --summary  Pfad zur JSON-Zusammenfassung (Standard: summary-latest-complex3.json)
  --outdir   Zielordner für Grafiken (Standard: plots_de)
  --dpi      Auflösung der PNG-Dateien (Standard: 300)

Die Skriptlogik aggregiert pro Technologie (target) über mehrere Runs, typischerweise auf Medianbasis.
Erzeugte Abbildungen (PNG mit hoher Auflösung, sowie PDF und SVG, jeweils ohne festgelegte Farben):
  1) tradeoff_bubble.*  : RPS vs. p95-Latenz, Blasengröße ∝ Fehlerrate
  2) rps_p95_combo.*    : Balken = RPS (links), Linie = p95-Latenz (rechts), Fehlerquote als Text
  3) latency_profile.*  : Latenz-Profil (p50/p90/p95/p99) je Technologie

Beispiel:
  python3 generate.py --summary summary-latest-complex3.json --outdir plots_de
"""
import argparse
import json
from pathlib import Path
import pandas as pd
import matplotlib.pyplot as plt


def load_summary(path: Path) -> pd.DataFrame:
    with path.open("r", encoding="utf-8") as f:
        raw = json.load(f)
    rows = []
    for r in raw.get("results", []):
        lat = r.get("latencyMs", {}) or {}
        rows.append({
            "target": r.get("target"),
            "run": r.get("name"),
            "requests": r.get("requests"),
            "ok": r.get("ok"),
            "fail": r.get("fail"),
            "rps": r.get("rps"),
            "latency_avg": lat.get("avg"),
            "latency_p50": lat.get("p50"),
            "latency_p90": lat.get("p90"),
            "latency_p95": lat.get("p95"),
            "latency_p99": lat.get("p99"),
        })
    df = pd.DataFrame(rows).dropna(subset=["target"])
    # Abgeleitete Kennzahlen
    df["error_rate"] = df.apply(lambda r: (r["fail"] or 0) / r["requests"] if r["requests"] else 0.0, axis=1)
    df["ok_rate"] = df.apply(lambda r: (r["ok"] or 0) / r["requests"] if r["requests"] else 0.0, axis=1)
    return df


def aggregate_by_target(df: pd.DataFrame) -> pd.DataFrame:
    agg = (
        df.groupby("target", as_index=False)
          .agg(
              runs=("run", "nunique"),
              requests_total=("requests", "sum"),
              ok_total=("ok", "sum"),
              fail_total=("fail", "sum"),
              rps_median=("rps", "median"),
              p50_median=("latency_p50", "median"),
              p90_median=("latency_p90", "median"),
              p95_median=("latency_p95", "median"),
              p99_median=("latency_p99", "median"),
              avg_latency_median=("latency_avg", "median"),
          )
    )
    agg["error_rate"] = agg.apply(
        lambda r: (r["fail_total"] or 0) / r["requests_total"] if r["requests_total"] else 0.0, axis=1
    )
    agg["ok_rate"] = agg.apply(
        lambda r: (r["ok_total"] or 0) / r["requests_total"] if r["requests_total"] else 0.0, axis=1
    )
    # Effizienzindizes (dimensionslos, je höher, desto besser)
    agg["effizienz_p95"] = agg.apply(
        lambda r: (r["rps_median"] or 0) / r["p95_median"] if r["p95_median"] else 0, axis=1
    )
    agg["effizienz_p99"] = agg.apply(
        lambda r: (r["rps_median"] or 0) / r["p99_median"] if r["p99_median"] else 0, axis=1
    )
    return agg.sort_values("target")


def save_figure(fig: plt.Figure, outdir: Path, stem: str, dpi: int) -> None:
    outdir.mkdir(parents=True, exist_ok=True)
    fig.tight_layout()
    fig.savefig(outdir / f"{stem}.png", dpi=dpi)
    fig.savefig(outdir / f"{stem}.pdf")
    fig.savefig(outdir / f"{stem}.svg")


def plot_tradeoff_bubble(agg: pd.DataFrame, outdir: Path, dpi: int) -> None:
    x = agg["p95_median"]
    y = agg["rps_median"]
    er = agg["error_rate"].clip(lower=0)  # Sicherheit
    labels = agg["target"]

    # Größen-Skalierung für sichtbare Blasen; keine festen Farben
    min_size = 60.0
    scale = 6000.0
    sizes = min_size + scale * (er ** 0.7)

    fig, ax = plt.subplots(figsize=(10, 6))
    ax.scatter(x, y, s=sizes, alpha=0.75)

    for xi, yi, lab in zip(x, y, labels):
        ax.annotate(lab, (xi, yi), xytext=(5, 5), textcoords="offset points", fontsize=9)

    ax.set_xlabel("Latenz p95 (ms) – je kleiner, desto besser")
    ax.set_ylabel("Anfragen pro Sekunde (RPS) – je größer, desto besser")
    ax.set_title("Technologievergleich: Durchsatz vs. Tail-Latenz (Blasengröße ∝ Fehlerrate)")
    ax.grid(True, linestyle="--", alpha=0.4)

    # Legende für beispielhafte Fehlerraten
    for ref in [0.0, 0.01, 0.05]:
        ax.scatter([], [], s=min_size + scale * (ref ** 0.7), label=f"Fehlerrate ≈ {int(ref*100)}%")
    ax.legend(title="Blasen-Leitfaden", frameon=True, loc="best")

    save_figure(fig, outdir, "tradeoff_bubble", dpi)
    plt.close(fig)


def plot_rps_p95_combo(agg: pd.DataFrame, outdir: Path, dpi: int) -> None:
    # Balken (RPS) + Linie (p95) mit zweiter Achse, plus Fehlerquote als Text
    x = list(agg["target"])
    rps = agg["rps_median"]
    p95 = agg["p95_median"]
    err = agg["error_rate"]

    fig, ax1 = plt.subplots(figsize=(10, 6))
    bars = ax1.bar(x, rps)
    ax1.set_ylabel("RPS (je größer, desto besser)")
    ax1.set_xlabel("Technologie")
    ax1.grid(True, axis="y", linestyle="--", alpha=0.4)

    ax2 = ax1.twinx()
    ax2.plot(x, p95, marker="o", linewidth=2)  # keine Farbangabe
    ax2.set_ylabel("Latenz p95 (ms) (je kleiner, desto besser)")

    # Fehlerquote über jedem Balken
    for rect, e in zip(bars, err):
        height = rect.get_height()
        ax1.annotate(f"Fehler: {e*100:.1f}%",
                     xy=(rect.get_x() + rect.get_width() / 2, height),
                     xytext=(0, 5),
                     textcoords="offset points",
                     ha="center", va="bottom", fontsize=9)

    ax1.set_title("Durchsatz und p95-Latenz nach Technologie")
    save_figure(fig, outdir, "rps_p95_combo", dpi)
    plt.close(fig)


def plot_latency_profile(agg: pd.DataFrame, outdir: Path, dpi: int) -> None:
    # Liniendiagramm mit mehreren Kennlinien (p50/p90/p95/p99) je Technologie
    percentiles = ["p50_median", "p90_median", "p95_median", "p99_median"]
    labels = ["p50", "p90", "p95", "p99"]

    fig, ax = plt.subplots(figsize=(10, 6))

    for _, row in agg.iterrows():
        y = [row[p] for p in percentiles]
        ax.plot(labels, y, marker="o", linewidth=2, label=row["target"])  # keine Farbangabe

    ax.set_xlabel("Perzentil", fontsize=24)
    ax.set_ylabel("Latenz (ms)", fontsize=24)
    ax.set_title("Latenz-Profil je Technologie (p50/p90/p95/p99)", fontsize=24)
    ax.grid(True, linestyle="--", alpha=0.4)
    ax.legend(title="Technologie", frameon=True, loc="best")

    save_figure(fig, outdir, "latency_profile", dpi)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser(description="Erzeugt hochwertige Vergleichsdiagramme mit deutschen Beschriftungen.")
    ap.add_argument("--summary", type=Path, default=Path("summary-latest-complex3.json"), help="Pfad zur JSON-Zusammenfassung")
    ap.add_argument("--outdir", type=Path, default=Path("plots_de"), help="Zielordner für Grafiken")
    ap.add_argument("--dpi", type=int, default=300, help="PNG-Auflösung (dpi)")
    args = ap.parse_args()

    args.outdir.mkdir(parents=True, exist_ok=True)

    df = load_summary(args.summary)
    agg = aggregate_by_target(df)

    # Tabellen abspeichern (für die Thesis)
    agg_csv = args.outdir / "aggregiert_pro_technologie.csv"
    df_csv = args.outdir / "runs_rohdaten.csv"
    agg.to_csv(agg_csv, index=False)
    df.to_csv(df_csv, index=False)

    # Diagramme erzeugen
    plot_tradeoff_bubble(agg, args.outdir, args.dpi)
    plot_rps_p95_combo(agg, args.outdir, args.dpi)
    plot_latency_profile(agg, args.outdir, args.dpi)

    print("Fertig. Dateien gespeichert in:", args.outdir.resolve())
    for name in ["tradeoff_bubble", "rps_p95_combo", "latency_profile"]:
        for ext in [".png", ".pdf", ".svg"]:
            print(" -", (args.outdir / f"{name}{ext}").resolve())


if __name__ == "__main__":
    main()
