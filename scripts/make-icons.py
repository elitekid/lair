#!/usr/bin/env python3
"""Generate app icons (assets/icon/SOURCE.md).

Rebuild assets/icon/generated/ from four sources in assets/icon/ containing the full-size icon (icon.svg),
the macOS layout (icon-macos.svg), a full square (icon-maskable.svg) and the mark alone (mark.svg).
Desktop windows, notifications and tray (png/app.png and app.ico) and Linux hicolor (png/*.png) use icon.svg.
The Dock and macOS installer (mac-dock.png and app.icns) use icon-macos.svg. Web assets (web/*) use icon.svg, icon-maskable.svg and mark.svg.
Edit assets/icon/*.svg, run python3 scripts/make-icons.py and commit the generated files too.
Rasterization uses the external rsvg-convert command (librsvg). Python needs only the standard library.
"""
import hashlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "icon"
OUT = SOURCE / "generated"
ICON_SVG = SOURCE / "icon.svg"
MASKABLE_SVG = SOURCE / "icon-maskable.svg"
MAC_SVG = SOURCE / "icon-macos.svg"
MARK_SVG = SOURCE / "mark.svg"
# Fingerprint order must match scripts/build.mjs.
SOURCES = (ICON_SVG, MASKABLE_SVG, MAC_SVG, MARK_SVG)

PNG_SIZES = (16, 24, 32, 48, 64, 128, 256, 512, 1024)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
FAVICON_SIZES = (16, 32, 48)
BADGE_SIZE = 96
# (format, pixel size). ic11 through ic14 are @2x versions of the next smaller size.
ICNS_TYPES = (("icp4", 16), ("icp5", 32), ("icp6", 64), ("ic07", 128), ("ic08", 256), ("ic09", 512), ("ic10", 1024),
              ("ic11", 32), ("ic12", 64), ("ic13", 256), ("ic14", 512))


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def render(svg_path, size, out_path):
    try:
        subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size), "-f", "png", "-o", str(out_path), str(svg_path)], check=True)
    except FileNotFoundError:
        fail("rsvg-convert 가 필요해(brew install librsvg 등)")
    except subprocess.CalledProcessError as error:
        fail(f"rsvg-convert 가 실패했어: {svg_path.name} {size}px ({error})")
    return out_path.read_bytes()


def badge_svg(source_text, path):
    """Write the small notification SVG to path with two white bubbles on transparency. Cut a gap in the rear bubble at the overlap."""
    shapes = re.findall(r'<path\b[^>]*?\bd="([^"]+)"', source_text)
    if len(shapes) != 2:
        fail("mark.svg 에서 말풍선 두 개를 찾지 못했어.")
    back, front = shapes
    path.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 5.5 32 32">'
        '<mask id="cut" maskUnits="userSpaceOnUse" x="0" y="0" width="40" height="40"><rect width="40" height="40" fill="#fff"/>'
        f'<path d="{front}" fill="#000" stroke="#000" stroke-width="3"/></mask>'
        f'<path d="{back}" fill="#fff" mask="url(#cut)"/><path d="{front}" fill="#fff"/></svg>', encoding="utf-8")
    return path


def sync_marks():
    """Copy bubble coordinates from the canonical mark.svg into all three icon SVGs, preserving their colors and positioning."""
    shapes = re.findall(r'<path\b[^>]*?\bd="([^"]+)"', MARK_SVG.read_text(encoding="utf-8"))
    if len(shapes) != 2:
        fail("mark.svg 에서 말풍선 두 개를 찾지 못했어.")
    for source in SOURCES:
        if source == MARK_SVG:
            continue
        text = source.read_bytes().decode("utf-8")
        head, opening, tail = text.rpartition("<g transform=")
        values = iter(shapes)
        tail, count = re.subn(r'(<path d=")[^"]+(")', lambda found: found[1] + next(values, "") + found[2], tail)
        if not opening or count != 2:
            fail(f"{source.name} 에서 마크 자리를 찾지 못했어.")
        updated = head + opening + tail
        if updated != text:
            source.write_bytes(updated.encode("utf-8"))


def write_ico(path, images):
    """Embed images (size, PNG bytes) in an ICO. Encode 256 as zero in the width and height bytes."""
    header = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    table = b""
    body = b""
    for size, data in images:
        byte = 0 if size >= 256 else size
        table += struct.pack("<BBBBHHII", byte, byte, 0, 0, 1, 32, len(data), offset)
        body += data
        offset += len(data)
    path.write_bytes(header + table + body)


def write_icns(path, items):
    """Encode b'icns' and total length (big-endian u32), then each 4-byte type, length (8 + data size) and PNG."""
    body = b"".join(kind.encode("ascii") + struct.pack(">I", 8 + len(data)) + data for kind, data in items)
    path.write_bytes(b"icns" + struct.pack(">I", 8 + len(body)) + body)


def main():
    for source in SOURCES:
        if not source.is_file():
            fail(f"원본 SVG 가 없어: {source.relative_to(ROOT).as_posix()}")
    if shutil.which("rsvg-convert") is None:
        fail("rsvg-convert 가 필요해(brew install librsvg 등)")
    sync_marks()
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "png").mkdir(parents=True)
    (OUT / "web").mkdir()

    png = {}
    for size in PNG_SIZES:
        png[size] = render(ICON_SVG, size, OUT / "png" / f"{size}.png")
    shutil.copyfile(OUT / "png" / "512.png", OUT / "app.png")

    with tempfile.TemporaryDirectory() as temp:
        temp_dir = Path(temp)
        mac_dock = render(MAC_SVG, 1024, OUT / "mac-dock.png")
        mac = {1024: mac_dock}
        for size in {size for _, size in ICNS_TYPES if size != 1024}:
            mac[size] = render(MAC_SVG, size, temp_dir / f"mac-{size}.png")
        write_icns(OUT / "app.icns", [(kind, mac[size]) for kind, size in ICNS_TYPES])

        write_ico(OUT / "app.ico", [(size, png[size] if size in png else render(ICON_SVG, size, temp_dir / f"ico-{size}.png")) for size in ICO_SIZES])
        write_ico(OUT / "web" / "favicon.ico", [(size, png[size] if size in png else render(ICON_SVG, size, temp_dir / f"fav-{size}.png")) for size in FAVICON_SIZES])
        render(MASKABLE_SVG, 180, OUT / "web" / "apple-touch-icon.png")
        badge = badge_svg(MARK_SVG.read_text(encoding="utf-8"), temp_dir / "notification-badge.svg")
        render(badge, BADGE_SIZE, OUT / "web" / "notification-badge.png")
    shutil.copyfile(ICON_SVG, OUT / "web" / "icon.svg")

    # Normalize CRLF checkouts to LF before hashing so fingerprints match scripts/build.mjs.
    digest = hashlib.sha256(b"".join(source.read_bytes().replace(b"\r\n", b"\n") for source in SOURCES)).hexdigest()
    (OUT / "source.sha256").write_text(f"{digest}\n", encoding="utf-8")

    print("만든 파일:")
    for path in sorted(OUT.rglob("*")):
        if path.is_file():
            print(f"  {path.relative_to(ROOT).as_posix()}")


if __name__ == "__main__":
    main()
