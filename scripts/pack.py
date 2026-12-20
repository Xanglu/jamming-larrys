#!/usr/bin/env python3
"""Build distributable extension packages for Chrome and Firefox.

Only files the browser actually loads are packaged: manifest, scripts, pages,
bundled Trystero, icons and the audio keepalive. Development files (node_modules,
src/, scripts/, opencode.json) stay out.

Outputs:
  dist/chrome/jamming-larrys/                 unpacked Chrome build
  dist/jamming-larrys-v<version>-chrome.zip    Chrome package (manifest at root)
  dist/firefox/jamming-larrys/                unpacked Firefox build
  dist/jamming-larrys-v<version>-firefox.xpi   Firefox package (manifest at root)
  dist/jamming-larrys-v<version>.zip           combined share bundle (folder at root)
"""

import copy
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
TOP_DIR = "jamming-larrys"

ALWAYS = [
    "manifest.json",
    "background.js",
    "compat.js",
    "state.js",
    "engine.js",
    "content.js",
    "content-radio.js",
    "content-spotify.js",
    "rg-bridge.js",
    "content.css",
    "offscreen.html",
    "offscreen.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "keepalive.wav",
    "assets/mascot.webp",
    "vendor/trystero.bundle.js",
    "INSTALL.txt",
]

# Extensions that must exist on disk when referenced from the manifest.
FILE_SUFFIXES = (".js", ".css", ".html", ".png", ".webp", ".wav", ".json")


def manifest_files():
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    found = []

    def walk(node):
        if isinstance(node, dict):
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)
        elif isinstance(node, str) and node.endswith(FILE_SUFFIXES):
            if "://" not in node and not node.startswith("_"):
                found.append(node)

    walk(manifest)
    return manifest, found


def browser_manifest(manifest, browser):
    """Return a manifest trimmed to the keys the target browser expects."""
    data = copy.deepcopy(manifest)
    background = data.get("background", {})

    if browser == "chrome":
        data.pop("browser_specific_settings", None)
        data["background"] = {"service_worker": background["service_worker"]}
    elif browser == "firefox":
        data.pop("minimum_chrome_version", None)
        data["background"] = {"scripts": background["scripts"]}
        # Firefox has no offscreen API; the engine runs in its background page.
        data["permissions"] = [p for p in data.get("permissions", []) if p != "offscreen"]
    else:
        raise ValueError(f"Unknown browser: {browser}")

    return data


def manifest_bytes(manifest):
    return (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def write_unpacked(out_dir, files, manifest):
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)
    for name in files:
        target = out_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if name == "manifest.json":
            target.write_bytes(manifest_bytes(manifest))
        else:
            shutil.copy2(ROOT / name, target)


def write_zip(out, files, manifest, root_prefix=""):
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in files:
            arcname = f"{root_prefix}{name}" if root_prefix else name
            if name == "manifest.json":
                archive.writestr(arcname, manifest_bytes(manifest))
            else:
                archive.write(ROOT / name, arcname)


def main():
    manifest, referenced = manifest_files()

    files = list(ALWAYS)
    for name in referenced:
        if name not in files:
            files.append(name)

    missing = [name for name in files if not (ROOT / name).is_file()]
    if missing:
        print("Missing runtime files:", ", ".join(missing), file=sys.stderr)
        return 1

    version = manifest["version"]
    DIST.mkdir(exist_ok=True)

    chrome_manifest = browser_manifest(manifest, "chrome")
    firefox_manifest = browser_manifest(manifest, "firefox")

    chrome_dir = DIST / "chrome" / TOP_DIR
    write_unpacked(chrome_dir, files, chrome_manifest)
    chrome_zip = DIST / f"{TOP_DIR}-v{version}-chrome.zip"
    write_zip(chrome_zip, files, chrome_manifest)

    firefox_dir = DIST / "firefox" / TOP_DIR
    write_unpacked(firefox_dir, files, firefox_manifest)
    firefox_xpi = DIST / f"{TOP_DIR}-v{version}-firefox.xpi"
    write_zip(firefox_xpi, files, firefox_manifest)

    share_zip = DIST / f"{TOP_DIR}-v{version}.zip"
    write_zip(share_zip, files, manifest, root_prefix=f"{TOP_DIR}/")

    print(f"Built {version}:")
    print(f"  {chrome_dir.relative_to(ROOT)}/  (unpacked Chrome, {len(files)} files)")
    print(f"  {chrome_zip.relative_to(ROOT)}  ({chrome_zip.stat().st_size / 1024:.1f} KB)")
    print(f"  {firefox_dir.relative_to(ROOT)}/  (unpacked Firefox, {len(files)} files)")
    print(f"  {firefox_xpi.relative_to(ROOT)}  ({firefox_xpi.stat().st_size / 1024:.1f} KB)")
    print(f"  {share_zip.relative_to(ROOT)}  ({share_zip.stat().st_size / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
