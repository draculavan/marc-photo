#!/usr/bin/env python3
"""Prepare non-destructive EXIF/orientation test fixtures from real concert photos.

Never modifies source files under G:\\AntigravityProjects\\Marc Photo\\.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

from PIL import Image, ImageOps
import piexif

PORTRAIT_SRC = Path(
    r"G:\AntigravityProjects\Marc Photo\2026-12-05_现场演出人像\final_01_dark_gold.jpg"
)
LANDSCAPE_SRC = Path(
    r"G:\AntigravityProjects\Marc Photo\2026-12-07_V博士专场\finals\02_MG_1470.jpg"
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def build_exif_bytes(
    *,
    width: int,
    height: int,
    orientation: int,
    make: str = "Canon",
    model: str = "Canon EOS R5",
    lens_model: str = "RF50mm F1.2 L USM",
    date_time_original: str = "2026:12:05 21:34:18",
    offset_time_original: str = "+08:00",
    f_number: tuple[int, int] = (14, 10),
    exposure_time: tuple[int, int] = (1, 250),
    iso: int = 800,
    focal_length: tuple[int, int] = (50, 1),
) -> bytes:
    exif_dict = {
        "0th": {
            piexif.ImageIFD.Make: make.encode("ascii"),
            piexif.ImageIFD.Model: model.encode("ascii"),
            piexif.ImageIFD.Orientation: orientation,
            piexif.ImageIFD.DateTime: date_time_original.encode("ascii"),
        },
        "Exif": {
            piexif.ExifIFD.DateTimeOriginal: date_time_original.encode("ascii"),
            piexif.ExifIFD.DateTimeDigitized: date_time_original.encode("ascii"),
            36881: offset_time_original.encode("ascii"),  # OffsetTimeOriginal
            36882: offset_time_original.encode("ascii"),  # OffsetTimeDigitized
            piexif.ExifIFD.LensModel: lens_model.encode("ascii"),
            piexif.ExifIFD.FNumber: f_number,
            piexif.ExifIFD.ExposureTime: exposure_time,
            piexif.ExifIFD.ISOSpeedRatings: iso,
            piexif.ExifIFD.FocalLength: focal_length,
            piexif.ExifIFD.PixelXDimension: width,
            piexif.ExifIFD.PixelYDimension: height,
        },
        "GPS": {},
        "1st": {},
        "thumbnail": None,
    }
    return piexif.dump(exif_dict)


def load_rgb_copy(src: Path) -> Image.Image:
    if not src.exists():
        raise FileNotFoundError(f"Read-only source photo not found: {src}")
    with Image.open(src) as im:
        im.load()
        return im.convert("RGB")


def generate_fixtures(out_dir: Path) -> dict[str, dict[str, object]]:
    out_dir.mkdir(parents=True, exist_ok=True)

    portrait_before = sha256_file(PORTRAIT_SRC)
    landscape_before = sha256_file(LANDSCAPE_SRC)

    portrait_img = load_rgb_copy(PORTRAIT_SRC)
    landscape_img = load_rgb_copy(LANDSCAPE_SRC)

    results: dict[str, dict[str, object]] = {}

    # 1. portrait_exif.jpg (upright 2:3 with Orientation=1 + realistic Canon EXIF)
    p_exif_path = out_dir / "portrait_exif.jpg"
    p_exif_bytes = build_exif_bytes(
        width=portrait_img.width,
        height=portrait_img.height,
        orientation=1,
    )
    portrait_img.save(p_exif_path, format="JPEG", quality=95, exif=p_exif_bytes)
    results["portrait_exif.jpg"] = {
        "path": str(p_exif_path),
        "width": portrait_img.width,
        "height": portrait_img.height,
        "orientation": 1,
    }

    # 2. portrait_rotated_exif6.jpg (pixels rotated 90° CCW so Orientation=6 restores upright 2:3)
    rotated_ccw = portrait_img.transpose(Image.Transpose.ROTATE_90)
    p_rot_path = out_dir / "portrait_rotated_exif6.jpg"
    p_rot_bytes = build_exif_bytes(
        width=rotated_ccw.width,
        height=rotated_ccw.height,
        orientation=6,
    )
    rotated_ccw.save(p_rot_path, format="JPEG", quality=95, exif=p_rot_bytes)

    # Sanity check: exif_transpose on saved file restores upright portrait dimensions
    with Image.open(p_rot_path) as check_im:
        transposed = ImageOps.exif_transpose(check_im)
        if transposed.size != portrait_img.size:
            raise AssertionError(
                f"Expected exif_transpose size {portrait_img.size}, got {transposed.size}"
            )
    results["portrait_rotated_exif6.jpg"] = {
        "path": str(p_rot_path),
        "stored_width": rotated_ccw.width,
        "stored_height": rotated_ccw.height,
        "transposed_width": portrait_img.width,
        "transposed_height": portrait_img.height,
        "orientation": 6,
    }

    # 3. landscape_ref.jpg (3:2 with EXIF for Image 2 dual-reference testing)
    l_ref_path = out_dir / "landscape_ref.jpg"
    l_ref_bytes = build_exif_bytes(
        width=landscape_img.width,
        height=landscape_img.height,
        orientation=1,
        make="Canon",
        model="Canon EOS R5",
        lens_model="RF24-70mm F2.8 L IS USM",
        date_time_original="2026:12:07 20:15:42",
        offset_time_original="+08:00",
        f_number=(28, 10),
        exposure_time=(1, 320),
        iso=1600,
        focal_length=(35, 1),
    )
    landscape_img.save(l_ref_path, format="JPEG", quality=95, exif=l_ref_bytes)
    results["landscape_ref.jpg"] = {
        "path": str(l_ref_path),
        "width": landscape_img.width,
        "height": landscape_img.height,
        "orientation": 1,
    }

    # 4. clean_no_exif.png (PNG copy without EXIF)
    clean_png_path = out_dir / "clean_no_exif.png"
    clean_img = Image.new("RGB", portrait_img.size)
    clean_img.paste(portrait_img)
    clean_img.save(clean_png_path, format="PNG")
    results["clean_no_exif.png"] = {
        "path": str(clean_png_path),
        "width": clean_img.width,
        "height": clean_img.height,
        "has_exif": False,
    }

    # Verify read-only source files were never modified
    if sha256_file(PORTRAIT_SRC) != portrait_before or sha256_file(LANDSCAPE_SRC) != landscape_before:
        raise RuntimeError("Source sample file checksum changed unexpectedly!")

    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate EXIF & orientation E2E fixtures from read-only concert photos."
    )
    parser.add_argument(
        "--out",
        default="tmp/fixtures",
        help="Output directory for generated fixtures (default: tmp/fixtures)",
    )
    args = parser.parse_args(argv)

    out_dir = Path(args.out)
    results = generate_fixtures(out_dir)
    print(json.dumps(results, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
