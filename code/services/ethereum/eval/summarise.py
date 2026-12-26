#!/usr/bin/env python3
"""Summarise eval/results/*.csv into the numbers quoted in the paper.

Run from code/services/ethereum:
    python3 eval/summarise.py [ETH_USD]

Prints, from the per-run CSVs written by measure.js, baseline.js and sweeps.js:
  - the median gas of every operation (and its spread, which should be ~0);
  - the life-cycle composites used in the paper's operations table;
  - the modelled USD cost of the core operations per deployment scenario;
  - per-step slopes of the scalability sweeps.
Nothing here is measured: it only reduces the CSVs, so no number in the paper
has to be copied by hand.
"""
import csv
import os
import statistics
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = os.path.join(HERE, "results")
ETH_USD = float(sys.argv[1]) if len(sys.argv) > 1 else 3000.0
SCENARIOS = [("Mainnet 10 gwei", 10), ("Mainnet 30 gwei", 30),
             ("Mainnet 100 gwei", 100), ("Layer-2 0.1 gwei", 0.1)]


def rows(name):
    path = os.path.join(RESULTS, name)
    if not os.path.exists(path):
        return []
    with open(path, newline="") as fh:
        return list(csv.DictReader(fh))


def medians(name):
    by_op = defaultdict(list)
    for r in rows(name):
        by_op[r["operation"]].append(int(r["gasUsed"]))
    return {op: (statistics.median(v), min(v), max(v), len(v)) for op, v in by_op.items()}


def fmt(n):
    return f"{int(round(n)):,}"


def usd(gas, gwei):
    return gas * gwei * 1e-9 * ETH_USD


def main():
    m = medians("measure.csv")
    b = medians("baseline.csv")

    print("== Per-operation gas (median, min, max, n) ==")
    for src, table in (("measure", m), ("baseline", b)):
        for op in sorted(table):
            med, lo, hi, n = table[op]
            print(f"{src:8} {op:28} {fmt(med):>12}  [{fmt(lo)}..{fmt(hi)}]  n={n}")

    g = lambda op: m[op][0] if op in m else float("nan")
    composites = {
        "Issue first certificate (addKeyToIdentity + addClaim cold)": g("addKeyToIdentity") + g("addClaim:cold"),
        "Issue next certificate (append)": g("certificate:append"),
        "Correct certificate (warm rewrite + revokeClaimBySignature)": g("certificate:correct"),
        "Revoke one of several (rewrite + revokeClaimBySignature)": g("certificate:revoke-one"),
        "Revoke last (removeClaim + revokeClaimBySignature)": g("certificate:revoke-last"),
    }
    print("\n== Composites ==")
    for k, v in composites.items():
        print(f"{k:62} {fmt(v):>12}")
    check = g("addClaim:warm") + g("revokeClaimBySignature")
    print(f"{'  check: addClaim:warm + revokeClaimBySignature':62} {fmt(check):>12}")

    if "anchor:cold" in b:
        issue = composites["Issue first certificate (addKeyToIdentity + addClaim cold)"]
        print(f"\nBaseline anchor:cold {fmt(b['anchor:cold'][0])}; "
              f"issue-first / anchor = {issue / b['anchor:cold'][0]:.1f}x; "
              f"issue-next / anchor = {composites['Issue next certificate (append)'] / b['anchor:cold'][0]:.1f}x")

    print(f"\n== Modelled USD (ETH = ${ETH_USD:,.0f}) ==")
    core = [
        ("Onboard institution (deployClaimIssuer)", g("deployClaimIssuer")),
        ("Onboard institution (identity proxy)", g("onboardIssuerIdentity")),
        ("Onboard student (deployIdentity)", g("deployIdentity")),
        *composites.items(),
    ]
    print(f"{'operation':62} " + " ".join(f"{s:>17}" for s, _ in SCENARIOS))
    for name, gas in core:
        print(f"{name:62} " + " ".join(f"{usd(gas, p):>17,.2f}" for _, p in SCENARIOS))

    # The set sweep's first row is the cold first write; slopes start at the
    # first rewrite (two certificates) so they measure the per-digest increment.
    for name, xcol, cols, skip in (
        ("sweep-issuers-summary.csv", "registrySize", ["resolveGas"], 0),
        ("sweep-claims-summary.csv", "claimsHeld", ["addClaimGas", "verifyGasFirst", "verifyGasLast", "verifyMs_med"], 0),
        ("sweep-set-summary.csv", "certificates", ["setBytes", "writeGas", "verifyGas", "verifyMs_med"], 1),
    ):
        data = rows(name)
        if not data:
            continue
        print(f"\n== {name} ==")
        print(f"{xcol:>14} " + " ".join(f"{c:>15}" for c in cols))
        for r in data:
            print(f"{r[xcol]:>14} " + " ".join(f"{r[c]:>15}" for c in cols))
        fit = data[skip:]
        xs = [float(r[xcol]) for r in fit]
        if len(xs) > 1:
            for c in cols:
                ys = [float(r[c]) for r in fit]
                slope = (ys[-1] - ys[0]) / (xs[-1] - xs[0])
                print(f"  slope {c}: {slope:,.1f} per {xcol} step of 1")


if __name__ == "__main__":
    main()
