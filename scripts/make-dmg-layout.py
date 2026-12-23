#!/usr/bin/env python3
"""Rebuild assets/dmg/template.dmg with the macOS installer background logo and icon layout. Run and commit only for logo or layout changes.

The background reference resolves only on this volume. Copying .DS_Store alone loses it, so package-mac-dmg.py adds the app to this image.
Only template creation requires rsvg-convert and the ds_store and mac_alias pip packages in a temporary virtual environment.
Unmount any volume named Lair first.
"""

from pathlib import Path
import shutil
import subprocess
import tempfile

from ds_store import DSStore
from mac_alias import Alias

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets/dmg"
WIDTH, HEIGHT = 660, 400
LOGO_HEIGHT = 120
LOGO_WIDTH = LOGO_HEIGHT * 545 / 240
# Icon centers keyed by the two names package-mac-dmg.py places on the volume.
ICONS = {"Lair.app": (180, 250), "Applications": (480, 250)}


def background(work):
    logo = (ROOT / "assets/logo/lair-logo-transparent-light.svg").read_text(encoding="utf-8")
    logo = logo.replace('width="545" height="240"', f'x="{(WIDTH - LOGO_WIDTH) / 2}" y="24" width="{LOGO_WIDTH}" height="{LOGO_HEIGHT}"')
    page = work / "background.svg"
    page.write_text(f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}">'
                    f'<rect width="100%" height="100%" fill="#ffffff"/>{logo}</svg>', encoding="utf-8")
    images = []
    for scale in (1, 2):
        images.append(work / f"background-{scale}x.png")
        subprocess.run(["rsvg-convert", "-z", str(scale), str(page), "-o", str(images[-1])], check=True)
    tiff = work / "background.tiff"
    subprocess.run(["tiffutil", "-cathidpicheck", *map(str, images), "-out", str(tiff)], check=True)
    return tiff


def layout(volume, store):
    with DSStore.open(str(store), "w+") as data:
        data["."]["vSrn"] = ("long", 1)
        data["."]["bwsp"] = {
            "WindowBounds": f"{{{{200, 160}}, {{{WIDTH}, {HEIGHT}}}}}", "ShowStatusBar": False, "ShowToolbar": False,
            "ShowTabView": False, "ShowPathbar": False, "ShowSidebar": False, "ContainerShowSidebar": False,
        }
        data["."]["icvp"] = {
            "viewOptionsVersion": 1, "backgroundType": 2,
            "backgroundImageAlias": Alias.for_file(str(volume / ".background/background.tiff")).to_bytes(),
            "backgroundColorRed": 1.0, "backgroundColorGreen": 1.0, "backgroundColorBlue": 1.0,
            "arrangeBy": "none", "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0,
            "iconSize": 112.0, "textSize": 13.0, "labelOnBottom": True, "showIconPreview": False, "showItemInfo": False,
            "scrollPositionX": 0.0, "scrollPositionY": 0.0,
        }
        for name, position in ICONS.items():
            data[name]["Iloc"] = position


def main():
    volume = Path("/Volumes/Lair")
    if volume.exists():
        raise SystemExit("/Volumes/Lair 를 먼저 꺼내.")
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lair-dmg-layout-") as temporary:
        work = Path(temporary)
        tiff = background(work)
        image = work / "layout.dmg"
        subprocess.run(["hdiutil", "create", "-volname", "Lair", "-size", "8m", "-fs", "HFS+", str(image)], check=True)
        subprocess.run(["hdiutil", "attach", "-nobrowse", "-noautoopen", str(image)], check=True)
        try:
            (volume / ".background").mkdir()
            shutil.copyfile(tiff, volume / ".background/background.tiff")
            layout(volume, volume / ".DS_Store")
            shutil.rmtree(volume / ".fseventsd", ignore_errors=True)
        finally:
            subprocess.run(["hdiutil", "detach", str(volume)], check=True)
        (OUT / "template.dmg").unlink(missing_ok=True)
        subprocess.run(["hdiutil", "convert", str(image), "-format", "UDZO", "-o", str(OUT / "template.dmg")], check=True)


if __name__ == "__main__":
    main()
