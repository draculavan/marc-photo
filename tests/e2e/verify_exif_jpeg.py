#!/usr/bin/env python3
"""Binary EXIF verification CLI for exported Marc Photo JPEGs.

Usage:
  python tests/e2e/verify_exif_jpeg.py <jpeg_path> [--expect-exifless]
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys

from PIL import Image
import piexif

TAG_OFFSET_TIME_ORIGINAL = 36881
TAG_OFFSET_TIME_DIGITIZED = 36882
DATE_TIME_ORIGINAL_RE = re.compile(r"^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$")
OFFSET_TIME_RE = re.compile(r"^(?:Z|[+-]\d{2}:\d{2})$")


def decode_ascii_tag(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        text = value.decode("ascii", errors="replace").replace("\x00", "").strip()
        return text or None
    if isinstance(value, str):
        text = value.replace("\x00", "").strip()
        return text or None
    return str(value).strip() or None


def verify_jpeg(
    jpeg_path: Path,
    *,
    expect_exifless: bool = False,
    expected_make: str | None = None,
    expected_model: str | None = None,
    expected_lens_model: str | None = None,
    expected_date_time_original: str | None = None,
    expected_offset_time_original: str | None = None,
) -> dict[str, object]:
    failures: list[str] = []

    if not jpeg_path.exists() or not jpeg_path.is_file():
        return {
            "ok": False,
            "path": str(jpeg_path),
            "expect_exifless": expect_exifless,
            "failures": [f"File does not exist: {jpeg_path}"],
        }

    image_format: str | None = None
    width: int | None = None
    height: int | None = None

    try:
        with Image.open(jpeg_path) as im:
            im.load()
            image_format = im.format
            width, height = im.size
    except Exception as exc:  # pragma: no cover - defensive CLI error guard
        return {
            "ok": False,
            "path": str(jpeg_path),
            "expect_exifless": expect_exifless,
            "failures": [f"PIL failed to open image: {exc}"],
        }

    if image_format != "JPEG":
        failures.append(f"Expected PIL format == 'JPEG', got {image_format!r}")

    try:
        exif_dict = piexif.load(str(jpeg_path))
    except Exception as exc:
        return {
            "ok": False,
            "path": str(jpeg_path),
            "format": image_format,
            "width": width,
            "height": height,
            "expect_exifless": expect_exifless,
            "failures": failures + [f"piexif.load() failed: {exc}"],
        }

    zeroth = exif_dict.get("0th", {}) or {}
    exif_ifd = exif_dict.get("Exif", {}) or {}

    orientation = zeroth.get(piexif.ImageIFD.Orientation)
    software = decode_ascii_tag(zeroth.get(piexif.ImageIFD.Software))
    make = decode_ascii_tag(zeroth.get(piexif.ImageIFD.Make))
    model = decode_ascii_tag(zeroth.get(piexif.ImageIFD.Model))

    date_time_original = decode_ascii_tag(
        exif_ifd.get(piexif.ExifIFD.DateTimeOriginal)
    )
    offset_time_original = decode_ascii_tag(
        exif_ifd.get(TAG_OFFSET_TIME_ORIGINAL)
    )
    offset_time_digitized = decode_ascii_tag(
        exif_ifd.get(TAG_OFFSET_TIME_DIGITIZED)
    )
    lens_model = decode_ascii_tag(exif_ifd.get(piexif.ExifIFD.LensModel))
    focal_length = exif_ifd.get(piexif.ExifIFD.FocalLength)
    f_number = exif_ifd.get(piexif.ExifIFD.FNumber)
    exposure_time = exif_ifd.get(piexif.ExifIFD.ExposureTime)
    iso = exif_ifd.get(piexif.ExifIFD.ISOSpeedRatings)

    # Mandatory checks regardless of --expect-exifless
    if orientation != 1:
        failures.append(
            f"0th IFD Orientation MUST equal 1, got {orientation!r}"
        )

    if software != "Marc Photo":
        failures.append(
            f"0th IFD Software MUST equal 'Marc Photo', got {software!r}"
        )

    if not expect_exifless:
        if not date_time_original or not DATE_TIME_ORIGINAL_RE.match(
            date_time_original
        ):
            failures.append(
                "Exif IFD DateTimeOriginal must match 'YYYY:MM:DD HH:MM:SS', "
                f"got {date_time_original!r}"
            )
        elif (
            expected_date_time_original is not None
            and date_time_original != expected_date_time_original
        ):
            failures.append(
                f"Expected DateTimeOriginal == {expected_date_time_original!r}, "
                f"got {date_time_original!r}"
            )

        if not offset_time_original or not OFFSET_TIME_RE.match(
            offset_time_original
        ):
            failures.append(
                "Exif IFD OffsetTimeOriginal (36881) must be non-empty offset "
                f"(e.g. '+08:00'), got {offset_time_original!r}"
            )
        elif (
            expected_offset_time_original is not None
            and offset_time_original != expected_offset_time_original
        ):
            failures.append(
                f"Expected OffsetTimeOriginal == {expected_offset_time_original!r}, "
                f"got {offset_time_original!r}"
            )

        if not make:
            failures.append("0th IFD Make must be non-empty")
        elif expected_make is not None and make != expected_make:
            failures.append(
                f"Expected Make == {expected_make!r}, got {make!r}"
            )

        if not model:
            failures.append("0th IFD Model must be non-empty")
        elif expected_model is not None and model != expected_model:
            failures.append(
                f"Expected Model == {expected_model!r}, got {model!r}"
            )

        if not lens_model:
            failures.append("Exif IFD LensModel must be non-empty")
        elif expected_lens_model is not None and lens_model != expected_lens_model:
            failures.append(
                f"Expected LensModel == {expected_lens_model!r}, got {lens_model!r}"
            )

    summary: dict[str, object] = {
        "ok": len(failures) == 0,
        "path": str(jpeg_path),
        "format": image_format,
        "width": width,
        "height": height,
        "expect_exifless": expect_exifless,
        "exif": {
            "orientation": orientation,
            "software": software,
            "make": make,
            "model": model,
            "lens_model": lens_model,
            "date_time_original": date_time_original,
            "offset_time_original": offset_time_original,
            "offset_time_digitized": offset_time_digitized,
            "focal_length": list(focal_length)
            if isinstance(focal_length, tuple)
            else focal_length,
            "f_number": list(f_number)
            if isinstance(f_number, tuple)
            else f_number,
            "exposure_time": list(exposure_time)
            if isinstance(exposure_time, tuple)
            else exposure_time,
            "iso": iso,
        },
        "failures": failures,
    }
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify binary JPEG EXIF metadata for Marc Photo exports."
    )
    parser.add_argument("jpeg_path", help="Path to exported JPEG file")
    parser.add_argument(
        "--expect-exifless",
        action="store_true",
        help="Only assert JPEG format, Orientation == 1, and Software == 'Marc Photo'",
    )
    parser.add_argument("--make", dest="expected_make", default=None)
    parser.add_argument("--model", dest="expected_model", default=None)
    parser.add_argument("--lens-model", dest="expected_lens_model", default=None)
    parser.add_argument(
        "--date-time-original", dest="expected_date_time_original", default=None
    )
    parser.add_argument(
        "--offset-time-original",
        dest="expected_offset_time_original",
        default=None,
    )

    args = parser.parse_args(argv)
    summary = verify_jpeg(
        Path(args.jpeg_path),
        expect_exifless=args.expect_exifless,
        expected_make=args.expected_make,
        expected_model=args.expected_model,
        expected_lens_model=args.expected_lens_model,
        expected_date_time_original=args.expected_date_time_original,
        expected_offset_time_original=args.expected_offset_time_original,
    )
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
