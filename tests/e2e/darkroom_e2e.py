#!/usr/bin/env python3
"""Real-browser E2E verification for Marc Photo Darkroom PWA (M2 / M3).

Runs headless Playwright Chromium at 390x844 (device_scale_factor=2) against
a live local server (wrangler dev + local-gemini-relay.mjs).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any

from playwright.sync_api import Browser, Page, Playwright, Request, Response, sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
PREPARE_FIXTURES_SCRIPT = REPO_ROOT / "tests" / "e2e" / "prepare_fixtures.py"
VERIFY_EXIF_SCRIPT = REPO_ROOT / "tests" / "e2e" / "verify_exif_jpeg.py"


def load_passcode_from_dev_vars(repo_root: Path) -> str:
    """Read DARKROOM_PASSCODE from .dev.vars (or env) without ever logging it."""
    env_val = os.environ.get("DARKROOM_PASSCODE", "").strip()
    if env_val:
        return env_val

    dev_vars = repo_root / ".dev.vars"
    if not dev_vars.exists():
        raise FileNotFoundError(
            f"Missing {dev_vars}; cannot read DARKROOM_PASSCODE at runtime."
        )

    for raw_line in dev_vars.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.strip() == "DARKROOM_PASSCODE":
            cleaned = value.strip().strip('"').strip("'")
            if cleaned:
                return cleaned

    raise RuntimeError("DARKROOM_PASSCODE not found in .dev.vars")


def ensure_fixtures(fixtures_dir: Path) -> dict[str, Path]:
    """Ensure deterministic EXIF/orientation fixtures exist via prepare_fixtures.py."""
    subprocess.run(
        [sys.executable, str(PREPARE_FIXTURES_SCRIPT), "--out", str(fixtures_dir)],
        cwd=str(REPO_ROOT),
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    required = {
        "portrait_rotated_exif6": fixtures_dir / "portrait_rotated_exif6.jpg",
        "portrait_exif": fixtures_dir / "portrait_exif.jpg",
        "landscape_ref": fixtures_dir / "landscape_ref.jpg",
        "clean_no_exif": fixtures_dir / "clean_no_exif.png",
    }
    for name, path in required.items():
        if not path.exists():
            raise FileNotFoundError(f"Expected fixture missing ({name}): {path}")
    return required


def launch_chromium(p: Playwright) -> Browser:
    """Launch headless Chromium, falling back to preinstalled local Chrome/Playwright binaries."""
    try:
        return p.chromium.launch(headless=True)
    except Exception:
        candidates: list[Path] = []
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            ms_pw = Path(local_app_data) / "ms-playwright"
            if ms_pw.exists():
                candidates.extend(sorted(ms_pw.glob("chromium-*/chrome-win64/chrome.exe"), reverse=True))
                candidates.extend(
                    sorted(
                        ms_pw.glob("chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"),
                        reverse=True,
                    )
                )
        candidates.append(Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"))

        for exe in candidates:
            if exe.exists():
                return p.chromium.launch(headless=True, executable_path=str(exe))
        return p.chromium.launch(headless=True, channel="chrome")


def assert_no_horizontal_overflow(page: Page, stage_label: str) -> dict[str, int]:
    dims = page.evaluate(
        "() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })"
    )
    if dims["scrollWidth"] > dims["innerWidth"]:
        raise AssertionError(
            f"[{stage_label}] Horizontal overflow detected: scrollWidth={dims['scrollWidth']} > innerWidth={dims['innerWidth']}"
        )
    return dims


def read_img_blob_base64(page: Page, selector: str) -> str:
    """Read the exact base64 payload (no data: prefix) from an <img> blob URL."""
    b64 = page.evaluate(
        """async (sel) => {
          const img = document.querySelector(sel);
          if (!img || !img.src) throw new Error('Image element or src missing: ' + sel);
          const resp = await fetch(img.src);
          const blob = await resp.blob();
          return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || '');
              const idx = res.indexOf(',');
              resolve(idx >= 0 ? res.slice(idx + 1) : res);
            };
            reader.onerror = () => reject(new Error('FileReader failed'));
            reader.readAsDataURL(blob);
          });
        }""",
        selector,
    )
    if not isinstance(b64, str) or len(b64) < 100:
        raise AssertionError(f"Unexpected blob base64 length for {selector}")
    return b64


def sha256_str(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def wait_for_v2_contact_sheet(page: Page) -> list[dict[str, Any]]:
    page.locator("header", has_text="V2 · 接触印相").wait_for(
        state="visible", timeout=15_000
    )
    page.wait_for_function(
        """() => {
          const grid = document.querySelector('section[aria-label="四宫格暗房印样灯箱"]');
          if (!grid) return false;
          const alertEl = grid.querySelector('[role="alert"]');
          if (alertEl) throw new Error('V2 plan error: ' + alertEl.textContent);
          const buttons = grid.querySelectorAll('button');
          for (const btn of buttons) {
            if ((btn.textContent || '').includes('单格重洗')) {
              throw new Error('V2 cell render failed permanently: ' + btn.textContent);
            }
          }
          const rawImg = grid.querySelector('img[alt="00 RAW 原片基准"]');
          if (!rawImg || !rawImg.complete || rawImg.naturalWidth <= 0) return false;
          for (const slot of ['01', '02', '03']) {
            const btn = grid.querySelector(`button[aria-label^="${slot} "]`);
            if (!btn) return false;
            const img = btn.querySelector('img');
            if (!img || !img.complete || img.naturalWidth <= 0) return false;
          }
          return true;
        }""",
        timeout=150_000,
    )

    v2_cells = page.evaluate(
        """() => {
          const grid = document.querySelector('section[aria-label="四宫格暗房印样灯箱"]');
          const out = [];
          for (const slot of ['01', '02', '03']) {
            const btn = grid.querySelector(`button[aria-label^="${slot} "]`);
            const img = btn.querySelector('img');
            const spans = Array.from(btn.querySelectorAll('span')).map(s => (s.textContent || '').trim());
            const label = spans.find(t => t !== slot) || '';
            out.push({
              slot,
              label,
              src: img.src,
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
            });
          }
          return out;
        }"""
    )
    cjk_re = re.compile(r"[\u4e00-\u9fff]")
    for cell in v2_cells:
        if cell["naturalWidth"] <= 0 or cell["naturalHeight"] <= 0:
            raise AssertionError(f"V2 cell {cell['slot']} has empty image: {cell}")
        if not cjk_re.search(cell["label"]):
            raise AssertionError(f"V2 cell {cell['slot']} missing Chinese label: {cell}")
    return v2_cells


def import_v1_master(
    page: Page,
    fixture_path: Path,
    director_requests: list[dict[str, Any]],
) -> dict[str, Any]:
    count_before = len(director_requests)
    shutter_btn = page.get_by_role("button", name=re.compile(r"选择相册原片"))
    shutter_btn.wait_for(state="visible", timeout=15_000)

    with page.expect_file_chooser(timeout=10_000) as fc_info:
        shutter_btn.click()
    fc_info.value.set_files(str(fixture_path))

    v1_img_selector = 'img[alt="已导入的原始底片预览"]'
    v1_img = page.locator(v1_img_selector)
    v1_img.wait_for(state="visible", timeout=20_000)

    page.wait_for_function(
        """(sel) => {
          const img = document.querySelector(sel);
          return Boolean(img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0);
        }""",
        arg=v1_img_selector,
        timeout=15_000,
    )
    page.wait_for_timeout(800)

    if len(director_requests) != count_before:
        raise AssertionError(
            f"Expected ZERO /api/director/* requests on import, got {len(director_requests) - count_before}"
        )

    v1_dims = page.evaluate(
        """(sel) => {
          const img = document.querySelector(sel);
          return { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
        }""",
        v1_img_selector,
    )
    if v1_dims["naturalHeight"] <= v1_dims["naturalWidth"]:
        raise AssertionError(f"Portrait was not decoded upright: {v1_dims}")
    v1_ratio = v1_dims["naturalWidth"] / v1_dims["naturalHeight"]
    if abs(v1_ratio - (2.0 / 3.0)) > 0.03:
        raise AssertionError(
            f"Expected 2:3 aspect ratio (~0.667), got {v1_ratio:.4f} ({v1_dims})"
        )

    v1_master_b64 = read_img_blob_base64(page, v1_img_selector)
    return {
        "dims": v1_dims,
        "ratio": v1_ratio,
        "b64": v1_master_b64,
        "sha256": sha256_str(v1_master_b64),
    }


def run_m2(base_url: str, screenshots_dir: Path) -> dict[str, Any]:
    passcode = load_passcode_from_dev_vars(REPO_ROOT)
    fixtures = ensure_fixtures(REPO_ROOT / "tmp" / "fixtures")
    portrait_fixture = fixtures["portrait_rotated_exif6"]
    screenshots_dir.mkdir(parents=True, exist_ok=True)

    console_errors: list[str] = []
    page_errors: list[str] = []
    director_requests: list[dict[str, Any]] = []
    render_requests: list[dict[str, Any]] = []

    def on_request(request: Request) -> None:
        if "/api/director/" not in request.url:
            return
        entry: dict[str, Any] = {
            "url": request.url,
            "method": request.method,
        }
        if request.post_data:
            try:
                entry["json"] = json.loads(request.post_data)
            except json.JSONDecodeError:
                entry["raw_len"] = len(request.post_data)
        director_requests.append(entry)
        if request.url.rstrip("/").endswith("/api/director/render"):
            render_requests.append(entry)

    with sync_playwright() as p:
        browser = launch_chromium(p)
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            locale="zh-CN",
        )
        page = context.new_page()

        page.on(
            "console",
            lambda msg: console_errors.append(msg.text)
            if msg.type == "error"
            else None,
        )
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("request", on_request)

        try:
            page.goto(base_url, wait_until="networkidle", timeout=30_000)
            passcode_input = page.locator("#darkroom-passcode")
            passcode_input.wait_for(state="visible", timeout=15_000)
            passcode_input.fill(passcode)
            page.get_by_role("button", name="解锁暗房").click()

            v1_info = import_v1_master(page, portrait_fixture, director_requests)

            exif_bar_text = page.locator(
                'section[aria-label="原片光学参数"]'
            ).inner_text()
            for needle in ("EOS R5", "RF50mm", "+08:00", "1/250", "ISO 800", "2:3"):
                if needle not in exif_bar_text:
                    raise AssertionError(
                        f"Missing '{needle}' in EXIF monospace bar: {exif_bar_text!r}"
                    )
            if "2026:12:05" not in exif_bar_text and "2026-12-05" not in exif_bar_text:
                raise AssertionError(
                    f"Missing capture date in EXIF monospace bar: {exif_bar_text!r}"
                )

            assert_no_horizontal_overflow(page, "V1")
            v1_screen = screenshots_dir / "m2_v1.png"
            page.screenshot(path=str(v1_screen), full_page=False)

            page.get_by_role("button", name=re.compile(r"自由摇 3 张小样")).click()
            v2_cells = wait_for_v2_contact_sheet(page)

            v2_proof_hashes = {
                sha256_str(
                    read_img_blob_base64(
                        page,
                        f'section[aria-label="四宫格暗房印样灯箱"] button[aria-label^="{slot} "] img',
                    )
                )
                for slot in ("01", "02", "03")
            }

            assert_no_horizontal_overflow(page, "V2")
            v2_screen = screenshots_dir / "m2_v2.png"
            page.screenshot(path=str(v2_screen), full_page=False)

            page.locator('button[aria-label^="01 "]').click()
            page.locator('section[aria-label="小样细审与原片对照舞台"]').wait_for(
                state="visible", timeout=15_000
            )
            assert_no_horizontal_overflow(page, "V3")

            grain_pill = page.get_by_role("button", name="颗粒更细")
            grain_pill.click()
            if grain_pill.get_attribute("aria-pressed") != "true":
                raise AssertionError("Failed to toggle '颗粒更细' pill on V3")

            page.get_by_label("一句微调指令").fill("保留皮肤质感")

            tier_2k_btn = page.get_by_role("button", name="2K 默认")
            if tier_2k_btn.get_attribute("aria-pressed") != "true":
                raise AssertionError("Expected '[2K 默认]' to be selected on V3")

            render_count_before_print = len(render_requests)
            page.get_by_role("button", name="冲印母版").click()

            page.wait_for_function(
                """() => {
                  const v3Alert = document.querySelector('section[aria-label="暗房微调与母版冲印台"] [role="alert"]');
                  if (v3Alert) throw new Error('V3 print error: ' + v3Alert.textContent);
                  const header = document.querySelector('header');
                  if (!header || !header.textContent.includes('V4 · MASTER')) return false;
                  const img = document.querySelector('img[alt$=" 成片"]');
                  return Boolean(img && img.complete && img.naturalWidth > 1200);
                }""",
                timeout=150_000,
            )

            v4_dims = page.evaluate(
                """() => {
                  const img = document.querySelector('img[alt$=" 成片"]');
                  return { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
                }"""
            )
            if v4_dims["naturalWidth"] <= 1200:
                raise AssertionError(f"Expected 2K master naturalWidth > 1200, got {v4_dims}")
            if v4_dims["naturalHeight"] <= v4_dims["naturalWidth"]:
                raise AssertionError(f"Expected upright 2:3 portrait in V4, got {v4_dims}")
            v4_ratio = v4_dims["naturalWidth"] / v4_dims["naturalHeight"]
            if abs(v4_ratio - (2.0 / 3.0)) > 0.03:
                raise AssertionError(
                    f"Expected 2:3 aspect ratio in V4 (~0.667), got {v4_ratio:.4f} ({v4_dims})"
                )

            assert_no_horizontal_overflow(page, "V4")
            v4_screen = screenshots_dir / "m2_v3_v4.png"
            page.screenshot(path=str(v4_screen), full_page=False)

            new_renders = render_requests[render_count_before_print:]
            renders_2k = [
                req
                for req in new_renders
                if isinstance(req.get("json"), dict) and req["json"].get("tier") == "2K"
            ]
            if len(renders_2k) != 1:
                raise AssertionError(
                    f"Expected exactly 1 tier='2K' /api/director/render request, got {len(renders_2k)}"
                )

            render_2k_payload = renders_2k[0]["json"]
            sent_b64 = render_2k_payload.get("image1Base64", "")
            sent_sha256 = sha256_str(sent_b64)
            if sent_b64 != v1_info["b64"] or sent_sha256 != v1_info["sha256"]:
                raise AssertionError(
                    f"Master Origin Rule violated! 2K render image1Base64 sha256={sent_sha256} != V1 master sha256={v1_info['sha256']}"
                )
            if sent_sha256 in v2_proof_hashes:
                raise AssertionError(
                    "Master Origin Rule violated! 2K render image1Base64 matched a 1K proof image!"
                )

            if console_errors:
                raise AssertionError(f"Console errors detected: {console_errors}")
            if page_errors:
                raise AssertionError(f"Uncaught page errors detected: {page_errors}")

            return {
                "ok": True,
                "stage": "m2",
                "viewport": "390x844@2x",
                "v1": {
                    "dims": v1_info["dims"],
                    "aspect_ratio": round(v1_info["ratio"], 4),
                    "master_sha256": v1_info["sha256"],
                    "auto_director_calls_on_import": 0,
                    "screenshot": str(v1_screen),
                },
                "v2": {
                    "cells": v2_cells,
                    "screenshot": str(v2_screen),
                },
                "v4": {
                    "dims": v4_dims,
                    "aspect_ratio": round(v4_ratio, 4),
                    "master_origin_verified": True,
                    "render_2k_image1_sha256": sent_sha256,
                    "screenshot": str(v4_screen),
                },
                "console_errors": len(console_errors),
                "page_errors": len(page_errors),
            }
        finally:
            context.close()
            browser.close()


def wait_for_v4_master(page: Page, stage_label: str) -> dict[str, int]:
    page.wait_for_function(
        """() => {
          const alerts = Array.from(document.querySelectorAll('[role="alert"]'));
          for (const al of alerts) {
            if (al.textContent && al.textContent.trim()) {
              throw new Error('Alert during render: ' + al.textContent.trim());
            }
          }
          const header = document.querySelector('header');
          if (!header || !header.textContent.includes('V4 · MASTER')) return false;
          const stage = document.querySelector('section[aria-label="母版放大细审与原片对照舞台"]');
          if (!stage) return false;
          const img = stage.querySelector('img[alt$=" 成片"]');
          return Boolean(img && img.complete && img.naturalWidth > 1200);
        }""",
        timeout=150_000,
    )
    dims = page.evaluate(
        """() => {
          const img = document.querySelector('section[aria-label="母版放大细审与原片对照舞台"] img[alt$=" 成片"]');
          return { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
        }"""
    )
    if dims["naturalWidth"] <= 1200 or dims["naturalHeight"] <= dims["naturalWidth"]:
        raise AssertionError(f"[{stage_label}] Unexpected V4 2K portrait dimensions: {dims}")
    ratio = dims["naturalWidth"] / dims["naturalHeight"]
    if abs(ratio - (2.0 / 3.0)) > 0.03:
        raise AssertionError(f"[{stage_label}] Unexpected 2:3 ratio {ratio:.4f}: {dims}")
    return dims


def run_m3(base_url: str, screenshots_dir: Path) -> dict[str, Any]:
    passcode = load_passcode_from_dev_vars(REPO_ROOT)
    fixtures = ensure_fixtures(REPO_ROOT / "tmp" / "fixtures")
    portrait_rot_fixture = fixtures["portrait_rotated_exif6"]
    portrait_exif_fixture = fixtures["portrait_exif"]
    landscape_ref_fixture = fixtures["landscape_ref"]
    screenshots_dir.mkdir(parents=True, exist_ok=True)
    exported_jpg_path = REPO_ROOT / "tmp" / "exported_master.jpg"
    if exported_jpg_path.exists():
        exported_jpg_path.unlink()

    console_errors: list[str] = []
    expected_probe_401_errors: list[str] = []
    negative_auth_probe_active = False
    page_errors: list[str] = []
    director_requests: list[dict[str, Any]] = []
    plan_requests: list[dict[str, Any]] = []
    render_requests: list[dict[str, Any]] = []
    recipe_responses: list[dict[str, Any]] = []

    def on_console(msg: Any) -> None:
        if msg.type != "error":
            return
        text = msg.text
        if negative_auth_probe_active and "401" in text and "Failed to load resource" in text:
            expected_probe_401_errors.append(text)
            return
        console_errors.append(text)

    def on_request(request: Request) -> None:
        if "/api/director/" not in request.url:
            return
        entry: dict[str, Any] = {
            "url": request.url,
            "method": request.method,
        }
        if request.post_data:
            try:
                entry["json"] = json.loads(request.post_data)
            except json.JSONDecodeError:
                entry["raw_len"] = len(request.post_data)
        director_requests.append(entry)
        if request.url.rstrip("/").endswith("/api/director/plan"):
            plan_requests.append(entry)
        elif request.url.rstrip("/").endswith("/api/director/render"):
            render_requests.append(entry)

    def on_response(response: Response) -> None:
        if "/api/recipes" in response.url:
            recipe_responses.append(
                {
                    "method": response.request.method,
                    "status": response.status,
                }
            )

    with sync_playwright() as p:
        browser = launch_chromium(p)
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            locale="zh-CN",
            accept_downloads=True,
        )
        page = context.new_page()

        page.on("console", on_console)
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("request", on_request)
        page.on("response", on_response)

        try:
            # 1. V0 negative check -> unlock with runtime .dev.vars passcode
            page.goto(base_url, wait_until="networkidle", timeout=30_000)
            passcode_input = page.locator("#darkroom-passcode")
            passcode_input.wait_for(state="visible", timeout=15_000)
            assert_no_horizontal_overflow(page, "M3-V0")
            m3_v0_screen = screenshots_dir / "m3_v0.png"
            page.screenshot(path=str(m3_v0_screen), full_page=False)

            negative_auth_probe_active = True
            passcode_input.fill(f"{passcode}_invalid_probe")
            page.get_by_role("button", name="解锁暗房").click()
            err_banner = page.locator("#passcode-error")
            err_banner.wait_for(state="visible", timeout=10_000)
            negative_auth_probe_active = False
            if not passcode_input.is_visible():
                raise AssertionError("Expected wrong passcode to remain on V0")

            passcode_input.fill(passcode)
            page.get_by_role("button", name="解锁暗房").click()

            # 2. V1 import portrait_rotated_exif6.jpg
            v1_info = import_v1_master(page, portrait_rot_fixture, director_requests)

            exif_section = page.locator('section[aria-label="原片光学参数"]')
            exif_bar_text = exif_section.inner_text()
            for needle in ("EOS R5", "RF50mm", "+08:00", "1/250", "ISO 800", "2:3"):
                if needle not in exif_bar_text:
                    raise AssertionError(
                        f"Missing '{needle}' in EXIF bar: {exif_bar_text!r}"
                    )
            if "2026-12-05" not in exif_bar_text and "2026:12:05" not in exif_bar_text:
                raise AssertionError(f"Missing capture date in EXIF bar: {exif_bar_text!r}")

            # Verify full +08:00 visible without '...' truncation
            tz_check = page.evaluate(
                """() => {
                  const sec = document.querySelector('section[aria-label="原片光学参数"]');
                  const spans = Array.from(sec.querySelectorAll('span, p'));
                  const target = spans.find(el => (el.textContent || '').includes('+08:00'));
                  if (!target) return { found: false };
                  const rect = target.getBoundingClientRect();
                  return {
                    found: true,
                    text: target.textContent,
                    scrollWidth: target.scrollWidth,
                    clientWidth: target.clientWidth,
                    right: rect.right,
                    innerWidth: window.innerWidth,
                  };
                }"""
            )
            if (
                not tz_check.get("found")
                or "..." in tz_check["text"]
                or "…" in tz_check["text"]
                or tz_check["scrollWidth"] > tz_check["clientWidth"] + 1
                or tz_check["right"] > tz_check["innerWidth"] + 1
            ):
                raise AssertionError(f"EXIF +08:00 truncation/clipping detected: {tz_check}")

            # Verify no doubled icon glyphs on V1 buttons
            blind_btn = page.get_by_role("button", name="自由摇 3 张小样")
            recipes_pill = page.get_by_role("button", name="我的配方")
            if "🎲" in blind_btn.inner_text():
                raise AssertionError(f"Doubled dice glyph in V1 CTA: {blind_btn.inner_text()!r}")
            if "★" in recipes_pill.inner_text():
                raise AssertionError(f"Doubled star glyph in V1 pill: {recipes_pill.inner_text()!r}")

            assert_no_horizontal_overflow(page, "M3-V1")
            m3_v1_screen = screenshots_dir / "m3_v1.png"
            page.screenshot(path=str(m3_v1_screen), full_page=False)

            # 3. V2 -> OLED telemetry & 0ms labels -> Abort probe -> '换一批' -> V3 -> V4
            v2_render_start_idx = len(render_requests)
            blind_btn.click()
            telemetry_bar = page.locator('[aria-label="暗房实时遥测"]')
            telemetry_bar.wait_for(state="visible", timeout=10_000)
            # Wait briefly so 0ms seeds & rotating aperture blades are visible in V2 loading state
            page.wait_for_function(
                """() => {
                  const grid = document.querySelector('section[aria-label="四宫格暗房印样灯箱"]');
                  if (!grid) return false;
                  const busy = grid.querySelectorAll('[aria-busy="true"]');
                  return busy.length >= 1;
                }""",
                timeout=10_000,
            )
            page.wait_for_timeout(350)
            telemetry_text = telemetry_bar.inner_text()
            for token in ("① 传片", "② 导演", "③ 美西显影"):
                if token not in telemetry_text:
                    raise AssertionError(f"Missing telemetry token {token!r} in {telemetry_text!r}")
            assert_no_horizontal_overflow(page, "M3-V2-loading")
            m3_v2_loading_screen = screenshots_dir / "m3_v2_loading.png"
            page.screenshot(path=str(m3_v2_loading_screen), full_page=False)

            v2_batch1_cells = wait_for_v2_contact_sheet(page)
            assert_no_horizontal_overflow(page, "M3-V2-batch1")
            m3_v2_screen = screenshots_dir / "m3_v2.png"
            page.screenshot(path=str(m3_v2_screen), full_page=False)

            # Verify 1K proof renders used lightweight 1024px proofBase64 (< 350 KB decoded)
            v2_1k_renders = [
                r
                for r in render_requests[v2_render_start_idx:]
                if isinstance(r.get("json"), dict) and r["json"].get("tier") == "1K"
            ]
            if len(v2_1k_renders) < 3:
                raise AssertionError(f"Expected >=3 1K renders in V2, got {len(v2_1k_renders)}")
            for req_entry in v2_1k_renders:
                b64_str = req_entry["json"].get("image1Base64", "")
                if len(b64_str) >= len(v1_info["b64"]):
                    raise AssertionError(
                        f"Expected 1K proof payload smaller than 2K working master ({len(b64_str)} vs {len(v1_info['b64'])})"
                    )
                approx_bytes = (len(b64_str) * 3) // 4
                if approx_bytes > 350_000:
                    raise AssertionError(
                        f"Expected 1K proof payload ~200-300KB (<=350KB), got {approx_bytes} bytes"
                    )

            batch1_labels = [c["label"] for c in v2_batch1_cells]
            batch1_hashes = [
                sha256_str(
                    read_img_blob_base64(
                        page,
                        f'section[aria-label="四宫格暗房印样灯箱"] button[aria-label^="{slot} "] img',
                    )
                )
                for slot in ("01", "02", "03")
            ]

            shuffle_btn = page.get_by_role("button", name="换一批")
            if "🎲" in shuffle_btn.inner_text():
                raise AssertionError(f"Doubled dice glyph in V2 shuffle: {shuffle_btn.inner_text()!r}")

            # Verify live Abort button works cleanly mid-flight before running batch 2
            shuffle_btn.click()
            abort_btn = telemetry_bar.get_by_role("button", name="中止")
            abort_btn.wait_for(state="visible", timeout=10_000)
            abort_btn.click()
            page.wait_for_timeout(400)
            assert_no_horizontal_overflow(page, "M3-V2-aborted")

            shuffle_btn.click()
            # Wait for batch 2 to start loading (or replace) then finish all 3 new cells
            page.wait_for_function(
                """(prevSrcs) => {
                  const grid = document.querySelector('section[aria-label="四宫格暗房印样灯箱"]');
                  if (!grid) return false;
                  const loading = grid.querySelector('[aria-busy="true"]');
                  if (loading) return true;
                  const imgs = Array.from(grid.querySelectorAll('button img')).map(i => i.src);
                  return imgs.length === 3 && imgs.some((s, idx) => s !== prevSrcs[idx]);
                }""",
                arg=[c["src"] for c in v2_batch1_cells],
                timeout=30_000,
            )
            v2_batch2_cells = wait_for_v2_contact_sheet(page)
            batch2_labels = [c["label"] for c in v2_batch2_cells]
            batch2_hashes = [
                sha256_str(
                    read_img_blob_base64(
                        page,
                        f'section[aria-label="四宫格暗房印样灯箱"] button[aria-label^="{slot} "] img',
                    )
                )
                for slot in ("01", "02", "03")
            ]
            if batch2_hashes == batch1_hashes and batch2_labels == batch1_labels:
                raise AssertionError("Expected '换一批' to produce new proposals/renders")
            assert_no_horizontal_overflow(page, "M3-V2-batch2")

            # Tap cell 01 into V3 -> quick-tweak -> Print Master (2K)
            page.locator('button[aria-label^="01 "]').click()
            page.locator('section[aria-label="小样细审与原片对照舞台"]').wait_for(
                state="visible", timeout=15_000
            )
            assert_no_horizontal_overflow(page, "M3-V3")

            grain_pill = page.get_by_role("button", name="颗粒更细")
            grain_pill.click()
            if grain_pill.get_attribute("aria-pressed") != "true":
                raise AssertionError("Failed to toggle '颗粒更细' pill on V3")
            page.get_by_label("一句微调指令").fill("保留皮肤质感")
            if page.get_by_role("button", name="2K 默认").get_attribute("aria-pressed") != "true":
                raise AssertionError("Expected '[2K 默认]' selected on V3")
            m3_v3_screen = screenshots_dir / "m3_v3.png"
            page.screenshot(path=str(m3_v3_screen), full_page=False)

            render_idx_before_v4 = len(render_requests)
            page.get_by_role("button", name="冲印母版").click()
            v4_dims = wait_for_v4_master(page, "M3-V4-initial")
            assert_no_horizontal_overflow(page, "M3-V4-initial")

            # Verify Master Origin Rule (turn-0 Image 1 hash)
            v4_render_2k = [
                r
                for r in render_requests[render_idx_before_v4:]
                if r.get("json", {}).get("tier") == "2K"
            ]
            if len(v4_render_2k) != 1:
                raise AssertionError(f"Expected 1 2K render request, got {len(v4_render_2k)}")
            if sha256_str(v4_render_2k[0]["json"].get("image1Base64", "")) != v1_info["sha256"]:
                raise AssertionError("Master Origin Rule violated on V3 -> V4 2K print!")

            # V4: press-and-hold original flash + 4x zoom
            v4_stage = page.locator('section[aria-label="母版放大细审与原片对照舞台"]')
            stage_box = v4_stage.bounding_box()
            if not stage_box:
                raise AssertionError("V4 stage bounding box unavailable")
            cx = stage_box["x"] + stage_box["width"] / 2
            cy = stage_box["y"] + stage_box["height"] / 2
            page.mouse.move(cx, cy)
            page.mouse.down()
            page.wait_for_timeout(260)
            flash_badge = v4_stage.inner_text()
            if "00 RAW · 原图" not in flash_badge:
                raise AssertionError(f"Press-and-hold did not flash 00 RAW: {flash_badge!r}")
            page.mouse.up()
            page.wait_for_timeout(80)

            # Test 4x zoom button + wheel zoom
            zoom_btn = page.get_by_role("button", name="快速放大至 4×")
            zoom_btn.click()
            page.wait_for_timeout(120)
            zoom_text = v4_stage.inner_text()
            if "4.0×" not in zoom_text:
                raise AssertionError(f"Expected 4.0× zoom readout on V4 stage, got {zoom_text!r}")
            assert_no_horizontal_overflow(page, "M3-V4-zoom")
            m3_v4_zoom_screen = screenshots_dir / "m3_v4_zoom.png"
            page.screenshot(path=str(m3_v4_zoom_screen), full_page=False)

            # Reset to 1x and test wheel zoom briefly
            page.get_by_role("button", name="恢复 1× 全图视图").click()
            page.mouse.move(cx, cy)
            page.mouse.wheel(0, -180)
            page.wait_for_timeout(120)
            if "1.0×" in v4_stage.inner_text():
                raise AssertionError("Mouse wheel zoom did not increase V4 scale above 1.0×")
            page.get_by_role("button", name="恢复 1× 全图视图").click()

            # V4: Split-curtain switch toggle + horizontal pointer drag
            split_switch = page.locator('input[aria-label="拉帘对比模式"]')
            split_label_text = page.locator("label", has_text="拉帘对比").inner_text()
            if "⇄" in split_label_text:
                raise AssertionError(f"Doubled split glyph in V4 label: {split_label_text!r}")
            split_switch.click(force=True)
            page.locator("span", has_text="左右拖动拉帘对比").wait_for(
                state="visible", timeout=5_000
            )
            page.mouse.move(cx, cy)
            page.mouse.down()
            page.mouse.move(stage_box["x"] + stage_box["width"] * 0.78, cy, steps=10)
            page.mouse.up()
            page.wait_for_timeout(100)

            clip_style = page.evaluate(
                """() => {
                  const img = document.querySelector('img[alt="Image 1 原始底片"]');
                  return img ? img.style.clipPath : '';
                }"""
            )
            if not clip_style or "50.00%" in clip_style:
                raise AssertionError(f"Split curtain drag did not update clipPath: {clip_style!r}")
            assert_no_horizontal_overflow(page, "M3-V4-curtain")
            m3_v4_curtain_screen = screenshots_dir / "m3_v4_curtain.png"
            page.screenshot(path=str(m3_v4_curtain_screen), full_page=False)

            # Turn off split curtain before export
            split_switch.click(force=True)

            # V4: Click '存入系统相册' -> desktop fallback .jpg download -> verify_exif_jpeg.py
            with page.expect_download(timeout=20_000) as dl_info:
                page.get_by_role("button", name="存入系统相册").click()
            dl = dl_info.value
            dl.save_as(str(exported_jpg_path))
            if not exported_jpg_path.exists() or exported_jpg_path.stat().st_size < 10_000:
                raise AssertionError(f"Exported JPEG missing or too small: {exported_jpg_path}")

            verify_proc = subprocess.run(
                [
                    sys.executable,
                    str(VERIFY_EXIF_SCRIPT),
                    str(exported_jpg_path),
                    "--make",
                    "Canon",
                    "--model",
                    "Canon EOS R5",
                    "--lens-model",
                    "RF50mm F1.2 L USM",
                    "--date-time-original",
                    "2026:12:05 21:34:18",
                    "--offset-time-original",
                    "+08:00",
                ],
                cwd=str(REPO_ROOT),
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            exif_verify_json = json.loads(verify_proc.stdout)

            # V4: Save recipe '黑金舞台测试' via /api/recipes
            save_recipe_btn = page.get_by_role("button", name="存为暗房配方")
            if "★" in save_recipe_btn.inner_text():
                raise AssertionError(f"Doubled star glyph in V4 save recipe: {save_recipe_btn.inner_text()!r}")
            save_recipe_btn.click()
            page.get_by_label("暗房配方名称").fill("黑金舞台测试")
            recipes_count_before = len(recipe_responses)
            page.locator("header form button[type='submit']").click()
            page.locator('header [role="status"]', has_text="已存为「黑金舞台测试」").wait_for(
                state="visible", timeout=15_000
            )
            if not any(
                r["method"] == "POST" and r["status"] == 200
                for r in recipe_responses[recipes_count_before:]
            ):
                raise AssertionError(f"Expected POST /api/recipes 200, got {recipe_responses}")

            # 4. V4 -> 修下一张 (V1) -> import portrait_exif.jpg -> D1 -> tap '黑金舞台测试' -> 1-step 2K to V4
            page.get_by_role("button", name="修下一张").click()
            v1_recipe_master = import_v1_master(page, portrait_exif_fixture, director_requests)

            page.get_by_role("button", name="我的配方").click()
            drawer = page.locator('section[role="dialog"][aria-label="胶卷与云端配方盒"]')
            drawer.wait_for(state="visible", timeout=15_000)
            recipe_row = drawer.locator("ul li button", has_text="黑金舞台测试").first
            recipe_row.wait_for(state="visible", timeout=15_000)
            assert_no_horizontal_overflow(page, "M3-D1")
            m3_d1_screen = screenshots_dir / "m3_d1.png"
            page.screenshot(path=str(m3_d1_screen), full_page=False)

            plan_idx_before_recipe = len(plan_requests)
            render_idx_before_recipe = len(render_requests)
            recipe_row.click()

            v4_recipe_dims = wait_for_v4_master(page, "M3-V4-recipe")
            assert_no_horizontal_overflow(page, "M3-V4-recipe")

            recipe_plans = plan_requests[plan_idx_before_recipe:]
            recipe_renders = render_requests[render_idx_before_recipe:]
            if len(recipe_plans) != 1 or recipe_plans[0].get("json", {}).get("mode") != "recipe":
                raise AssertionError(f"Expected 1 mode='recipe' plan request, got {recipe_plans}")
            if len(recipe_renders) != 1 or recipe_renders[0].get("json", {}).get("tier") != "2K":
                raise AssertionError(f"Expected 1 tier='2K' render request (skipping V2), got {recipe_renders}")
            if sha256_str(recipe_renders[0]["json"].get("image1Base64", "")) != v1_recipe_master["sha256"]:
                raise AssertionError("Master Origin Rule violated on 1-step D1 recipe render!")

            # 5. Open D1 Tab 2 (本机最近胶卷, IndexedDB) -> verify rolls listed -> reopen a roll in V4
            page.get_by_role("button", name="胶卷与配方盒").click()
            drawer.wait_for(state="visible", timeout=15_000)
            drawer.get_by_role("tab", name="本机最近胶卷").click()
            roll_items = drawer.locator("ul li")
            roll_items.first.wait_for(state="visible", timeout=15_000)
            roll_count = roll_items.count()
            if roll_count < 2:
                raise AssertionError(f"Expected >= 2 rolls in IndexedDB history, got {roll_count}")

            # Tap the second roll to reopen in V4
            roll_items.nth(1).locator("button").first.click()
            drawer.wait_for(state="hidden", timeout=10_000)
            v4_reopened_dims = wait_for_v4_master(page, "M3-V4-reopened-roll")
            if page.get_by_role("button", name="继续微调").is_disabled():
                raise AssertionError("Expected '继续微调' enabled on reopened IndexedDB roll")
            assert_no_horizontal_overflow(page, "M3-V4-reopened")

            # 6. Back to V1 -> import portrait_exif.jpg -> attach landscape_ref.jpg (仅借影调色彩) -> surgical -> 2K V4
            page.get_by_role("button", name="修下一张").click()
            v1_surg_master = import_v1_master(page, portrait_exif_fixture, director_requests)

            page.get_by_role("button", name="添加或管理参考图").click()
            ref_panel = page.locator('section[aria-label="参考图（Image 2）单职责设定"]')
            ref_panel.wait_for(state="visible", timeout=10_000)
            ref_panel.get_by_role("button", name="仅借影调色彩").click()

            with page.expect_file_chooser(timeout=10_000) as ref_fc:
                ref_panel.get_by_role("button", name="选参考图").click()
            ref_fc.value.set_files(str(landscape_ref_fixture))
            ref_thumb = ref_panel.locator('img[alt="参考图缩略图"]')
            ref_thumb.wait_for(state="visible", timeout=15_000)
            ref_b64 = read_img_blob_base64(page, 'img[alt="参考图缩略图"]')
            ref_sha256 = sha256_str(ref_b64)

            surgical_text = "去掉背景边缘多余杂物，保留人物与舞台灯光"
            page.get_by_label("一句话直修指令").fill(surgical_text)
            assert_no_horizontal_overflow(page, "M3-V1-surgery-setup")

            plan_idx_before_surg = len(plan_requests)
            render_idx_before_surg = len(render_requests)
            page.get_by_role("button", name="直修 2K").click()

            v4_surg_dims = wait_for_v4_master(page, "M3-V4-surgical")
            assert_no_horizontal_overflow(page, "M3-V4-surgical")
            m3_v1_surgery_screen = screenshots_dir / "m3_v1_surgery.png"
            page.screenshot(path=str(m3_v1_surgery_screen), full_page=False)

            surg_plans = plan_requests[plan_idx_before_surg:]
            surg_renders = render_requests[render_idx_before_surg:]
            if len(surg_plans) != 1 or surg_plans[0].get("json", {}).get("mode") != "surgical":
                raise AssertionError(f"Expected 1 mode='surgical' plan request, got {surg_plans}")
            if surg_plans[0]["json"].get("image2Role") != "tone_color":
                raise AssertionError(f"Expected image2Role='tone_color', got {surg_plans[0]['json'].get('image2Role')}")
            if len(surg_renders) != 1 or surg_renders[0].get("json", {}).get("tier") != "2K":
                raise AssertionError(f"Expected 1 tier='2K' render request, got {surg_renders}")
            surg_render_json = surg_renders[0]["json"]
            if sha256_str(surg_render_json.get("image1Base64", "")) != v1_surg_master["sha256"]:
                raise AssertionError("Master Origin Rule violated on V1 surgical render!")
            if sha256_str(surg_render_json.get("image2Base64", "")) != ref_sha256:
                raise AssertionError("Expected image2Base64 to match attached reference image!")

            # 7. Reopen an earlier D1 roll after Image 2 session -> '继续微调' -> verify no stale Image 2 leak
            page.get_by_role("button", name="胶卷与配方盒").click()
            drawer.wait_for(state="visible", timeout=15_000)
            drawer.get_by_role("tab", name="本机最近胶卷").click()
            roll_items.first.wait_for(state="visible", timeout=15_000)
            roll_items.nth(1).locator("button").first.click()
            drawer.wait_for(state="hidden", timeout=10_000)
            wait_for_v4_master(page, "M3-V4-reopen-for-refine")

            page.get_by_role("button", name="继续微调").click()
            page.locator('section[aria-label="小样细审与原片对照舞台"]').wait_for(
                state="visible", timeout=15_000
            )
            assert_no_horizontal_overflow(page, "M3-V3-reopened-refine")
            page.get_by_role("button", name="暗部更沉").click()

            plan_idx_before_reopen_refine = len(plan_requests)
            render_idx_before_reopen_refine = len(render_requests)
            page.get_by_role("button", name="冲印母版").click()
            reopen_refine_dims = wait_for_v4_master(page, "M3-V4-reopen-refined")
            assert_no_horizontal_overflow(page, "M3-V4-reopen-refined")

            reopen_plans = plan_requests[plan_idx_before_reopen_refine:]
            reopen_renders = render_requests[render_idx_before_reopen_refine:]
            if len(reopen_plans) != 1 or reopen_plans[0].get("json", {}).get("mode") != "refine":
                raise AssertionError(f"Expected 1 mode='refine' plan on reopened roll, got {reopen_plans}")
            if "image2PreviewBase64" in reopen_plans[0]["json"] or "image2Role" in reopen_plans[0]["json"]:
                raise AssertionError("Stale Image 2 leaked into D1 reopened roll refine plan!")
            if len(reopen_renders) != 1 or reopen_renders[0].get("json", {}).get("tier") != "2K":
                raise AssertionError(f"Expected 1 tier='2K' render on reopened roll, got {reopen_renders}")
            if "image2Base64" in reopen_renders[0]["json"]:
                raise AssertionError("Stale Image 2 leaked into D1 reopened roll refine render!")

            if console_errors:
                raise AssertionError(f"Console errors detected: {console_errors}")
            if page_errors:
                raise AssertionError(f"Uncaught page errors detected: {page_errors}")

            return {
                "ok": True,
                "stage": "m3",
                "viewport": "390x844@2x",
                "v0_negative_check_passed": True,
                "v0": {
                    "screenshot": str(m3_v0_screen),
                },
                "v1": {
                    "dims": v1_info["dims"],
                    "tz_check": tz_check,
                    "auto_director_calls_on_import": 0,
                    "screenshot": str(m3_v1_screen),
                },
                "v2": {
                    "batch1_labels": batch1_labels,
                    "batch2_labels": batch2_labels,
                    "shuffle_replaced_batch": True,
                    "proof_payload_lightweight_verified": True,
                    "abort_verified": True,
                    "screenshots": [str(m3_v2_loading_screen), str(m3_v2_screen)],
                },
                "v3": {
                    "screenshot": str(m3_v3_screen),
                },
                "v4": {
                    "dims": v4_dims,
                    "zoom_4x_verified": True,
                    "hold_flash_verified": True,
                    "split_curtain_clip_path": clip_style,
                    "recipe_saved": "黑金舞台测试",
                    "exported_jpeg": str(exported_jpg_path),
                    "exif_verification": exif_verify_json,
                    "screenshots": [str(m3_v4_zoom_screen), str(m3_v4_curtain_screen)],
                },
                "d1": {
                    "recipe_1step_2k_dims": v4_recipe_dims,
                    "history_rolls_count": roll_count,
                    "reopened_roll_dims": v4_reopened_dims,
                    "reopened_roll_refine_dims": reopen_refine_dims,
                    "stale_image2_cleared_on_reopen": True,
                    "screenshot": str(m3_d1_screen),
                },
                "v1_dual_surgery": {
                    "image2_role": "tone_color",
                    "surgical_2k_dims": v4_surg_dims,
                    "image2_verified": True,
                    "screenshot": str(m3_v1_surgery_screen),
                },
                "console_errors": len(console_errors),
                "expected_negative_auth_401_logs": len(expected_probe_401_errors),
                "page_errors": len(page_errors),
            }
        finally:
            context.close()
            browser.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run real-browser E2E tests for Marc Photo Darkroom PWA."
    )
    parser.add_argument(
        "--url",
        default="http://127.0.0.1:8787",
        help="Running Darkroom app base URL (default: http://127.0.0.1:8787)",
    )
    parser.add_argument(
        "--stage",
        choices=("m2", "m3"),
        default="m2",
        help="Verification stage to run (m2 or m3)",
    )
    parser.add_argument(
        "--screenshots-dir",
        default="tmp/e2e_screens",
        help="Directory to write viewport screenshots (default: tmp/e2e_screens)",
    )
    args = parser.parse_args(argv)

    screens_dir = Path(args.screenshots_dir)
    if not screens_dir.is_absolute():
        screens_dir = REPO_ROOT / screens_dir

    if args.stage == "m3":
        summary = run_m3(args.url.rstrip("/"), screens_dir)
    else:
        summary = run_m2(args.url.rstrip("/"), screens_dir)

    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
