"""
Optional helper to pre-populate local `p3553/` packs from an existing KartSim clone
or copy specific tracks/karts/common packs into `KartSimReplayStudio/p3553/` for 100% air-gapped offline use.

Usage:
  python prefetch_packs.py --from-kartsim "D:\\path\\to\\KartSim\\mirror\\p3553" --to "./p3553" --tracks village_R01
"""
from __future__ import annotations

import argparse
import shutil
from pathlib import Path

COMMON_PACKS = (
    "aaa.pk",
    "track_common.rho",
    "DataPack1_00000.rho5",
    "DataPack1_00001.rho5",
    "DataPack2_00000.rho5",
    "DataPack4_00000.rho5",
)


def main() -> None:
    ap = argparse.ArgumentParser(description="Copy local KartSim p3553 packs into standalone replay app for air-gapped offline use")
    ap.add_argument("--from-kartsim", required=True, help="Path to KartSim/mirror/p3553 directory")
    ap.add_argument("--to", required=True, help="Destination p3553 directory inside KartSimReplayStudio")
    ap.add_argument("--tracks", nargs="*", default=["village_R01"], help="Track IDs to copy (e.g. village_R01 forest_R01)")
    ap.add_argument("--all", action="store_true", help="Copy ALL real (non-LFS-pointer) .rho/.rho5 packs")
    args = ap.parse_args()

    src = Path(args.from_kartsim)
    dst = Path(args.to)
    dst.mkdir(parents=True, exist_ok=True)

    wanted = set(COMMON_PACKS) | {f"track_{t}.rho" for t in args.tracks}
    copied = 0
    skipped_lfs = 0
    for p in sorted(src.iterdir()):
        if not p.is_file():
            continue
        if not args.all and p.name not in wanted:
            continue
        if p.stat().st_size < 1024 and p.name != "aaa.pk":
            skipped_lfs += 1
            continue
        shutil.copy2(p, dst / p.name)
        copied += 1
        print(f"  copied {p.name} ({p.stat().st_size / (1024 * 1024):.2f} MB)")

    print(f"Done: copied {copied} packs to {dst} (skipped {skipped_lfs} unpulled LFS pointers).")


if __name__ == "__main__":
    main()
