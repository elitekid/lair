#!/usr/bin/env python3
"""Package Linux desktop development builds (.deb and .tar.gz for x64 and arm64) manually with a verified Electron runtime.
Build the .deb ar and tar archives with the Python standard library on Macs without dpkg-deb. Skip Linux execution and signing.
--rpm (needs rpmbuild and bsdtar) and --appimage (needs mksquashfs and unsquashfs) are opt-in extra formats."""

import argparse
import gzip
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parent.parent
# Reuse Windows preview helpers for runtime downloads, build checks, hashes and notices. Avoid writing import caches to the repository.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("windows_preview", ROOT / "scripts" / "package-windows-preview.py")
common = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(common)

ARCHES = {"x64": {"deb": "amd64", "rpm": "x86_64", "machine": 62, "name": "x86-64"},
          "arm64": {"deb": "arm64", "rpm": "aarch64", "machine": 183, "name": "AArch64"}}
PACKAGE = "lair"
INSTALL_DIR = "/opt/lair"
# The new .deb takes over the 0.4.x name via Replaces, Conflicts and Provides. Keep the old executable path as a symlink for autostart entries.
OLD_PACKAGE = "lair-preview"
OLD_INSTALL_DIR = "/opt/lair-preview"
# The .deb links /usr/bin/lair to scripts/cli/lair, which resolves symlinks to locate itself.
# Reserve /usr/bin/lair for the wrapper. The desktop entry's Exec points directly to INSTALL_DIR/PACKAGE.
CLI_COMMAND = "lair"
CLI_SHELL_PATH = f"{INSTALL_DIR}/resources/bin/{CLI_COMMAND}"
DESKTOP_FILE = json.loads((ROOT / "src/shared/app-identity.json").read_text(encoding="utf-8"))["appId"] + ".desktop"  # The Wayland shortcuts portal requires a match with desktopName in src/desktop/main.ts.
DEPENDS = "libgtk-3-0t64 | libgtk-3-0, libnss3, libasound2t64 | libasound2, libgbm1, libxss1, libxtst6, libnotify4, libgomp1, xdg-utils"
RECOMMENDS = "bubblewrap, speech-dispatcher"  # .deb and .rpm
MAINTAINER = "Lair <noreply@example.invalid>"
SCOPE = ("Linux 개발판 수동 포장(.deb·.tar.gz, 선택하면 .rpm·AppImage). 실제 Linux 실행·서명은 포함하지 않음. 음성 입력 포함, "
         ".tar.gz 는 앱 안 갱신(설치 폴더의 부모에 쓸 수 있을 때, chrome-sandbox 가 root 4755 면 Electron 판이 같은 새 판만), "
         "AppImage 는 앱 안 갱신(AppImage 파일 교체), "
         ".deb·.rpm 은 새 판 알림과 받기 링크만(패키지 관리자로 다시 설치), "
         "원격 입력은 X11 세션만(Wayland 는 확인하지 않음).")
# Only .deb and .rpm packages carry this marker to show just a download link for updates. It sits outside resources/app and does not affect app_sha256.
INSTALL_KIND = "resources/install-kind"
# Capabilities are sonames so the same .rpm resolves on Fedora, RHEL and openSUSE, whose package names differ.
RPM_REQUIRES = ("libgtk-3.so.0()(64bit)", "libnss3.so()(64bit)", "libasound.so.2()(64bit)", "libgbm.so.1()(64bit)",
                "libXss.so.1()(64bit)", "libXtst.so.6()(64bit)", "libnotify.so.4()(64bit)", "libgomp.so.1()(64bit)", "/usr/bin/xdg-open")
# bsdtar reads .rpm files. It is the system tar on macOS.
BSDTAR = "/usr/bin/tar" if sys.platform == "darwin" else "bsdtar"
# Official static type2 AppImage runtime, pinned by SHA-256.
APPIMAGE_RUNTIME_VERSION = "20251108"
APPIMAGE_RUNTIMES = {"x64": ("runtime-x86_64", "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"),
                     "arm64": ("runtime-aarch64", "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444")}
APPIMAGE_RUNTIME_REPOSITORY = "https://github.com/AppImage/type2-runtime"
# Licences of the runtime and of the libraries it links statically (versions of the pinned release).
APPIMAGE_RUNTIME_NOTICE = "APPIMAGE-RUNTIME-NOTICE.txt"
# info.json platform suffix per output format, read by make-update-feed.mjs.
PLATFORM_SUFFIXES = {"tar.gz": "", "deb": "-deb", "rpm": "-rpm", "AppImage": "-appimage"}
ELECTRON_PLATFORMS = "https://github.com/electron/electron/blob/v{version}/README.md#platform-support"
# Always set executable bits on these files in case the runtime ZIP lost them.
EXECUTABLES = (PACKAGE, "chrome-sandbox", "chrome_crashpad_handler")


def robotjs_native(arch):
    """Return (install path, source path) for remote input via robotjs 0.9.1 (Node-API glibc prebuild node.napi.glibc.node)."""
    source = common.ROOT / "node_modules" / "robotjs" / "prebuilds" / f"linux-{arch}" / "node.napi.glibc.node"
    if not source.is_file():
        common.fail(f"robotjs linux-{arch} 부품이 없어: {source}. 저장소에서 npm install 후 다시 실행해 줘.")
    common.regular(source)
    return f"dist/screen/native/linux-{arch}/robotjs.node", source


def runtime_archive(version, cache, arch):
    """Get the official Electron Linux ZIP and checksum. The Windows helper hardcodes win32-x64 in filenames."""
    name = f"electron-v{version}-linux-{arch}.zip"
    release = f"https://github.com/electron/electron/releases/download/v{version}"
    sums_url = f"{release}/SHASUMS256.txt"
    archive_url = f"{release}/{name}"
    sums = cache / "SHASUMS256.txt"
    archive = cache / name
    common.cached_download(sums_url, sums)
    matches = []
    for line in sums.read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"([0-9a-fA-F]{64})\s+\*?(.+)", line)
        if match and match.group(2) == name:
            matches.append(match.group(1).lower())
    if len(matches) != 1:
        common.fail(f"공식 체크섬에서 Linux {arch} 파일을 하나로 확인할 수 없어: {sums}")
    common.cached_download(archive_url, archive)
    actual = common.digest(archive)
    if actual != matches[0]:
        common.fail(f"공식 SHA-256과 런타임 파일이 달라 사용을 중단했어: {archive}\n캐시를 자동으로 덮어쓰지 않았어.")
    return archive, {"version": version, "platform": "linux", "arch": arch,
                     "archive_url": archive_url, "checksums_url": sums_url,
                     "sha256": actual, "bytes": archive.stat().st_size,
                     "checksums_sha256": common.digest(sums)}


# ---------------------------------------------------------------------------
# Read ELF architecture and shared library dependencies.
# ---------------------------------------------------------------------------

def read_elf(path):
    """Read e_machine and DT_NEEDED entries from a 64-bit little-endian ELF file. Reject non-ELF input."""
    with path.open("rb") as handle:
        ident = handle.read(16)
        if ident[:4] != b"\x7fELF" or ident[4] != 2 or ident[5] != 1:
            common.fail(f"64비트 리틀엔디언 ELF 가 아니야: {path.name}")
        head = handle.read(48)
        _type, machine, _version, _entry, phoff, _shoff, _flags, _ehsize, phentsize, phnum = struct.unpack("<HHIQQQIHHH", head[:42])
        segments = []
        for index in range(phnum):
            handle.seek(phoff + index * phentsize)
            segments.append(struct.unpack("<IIQQQQQQ", handle.read(56)))
        loads = [(vaddr, offset, filesz) for kind, _flags2, offset, vaddr, _paddr, filesz, _memsz, _align in segments if kind == 1]
        dynamic = [(offset, filesz) for kind, _flags2, offset, _vaddr, _paddr, filesz, _memsz, _align in segments if kind == 2]
        needed = []
        if dynamic:
            handle.seek(dynamic[0][0])
            blob = handle.read(dynamic[0][1])
            names = []
            strtab = None
            for position in range(0, len(blob) - 15, 16):
                tag, value = struct.unpack("<qQ", blob[position:position + 16])
                if tag == 0:
                    break
                if tag == 1:
                    names.append(value)
                elif tag == 5:
                    strtab = value
            if names and strtab is not None:
                base = next((offset + strtab - vaddr for vaddr, offset, filesz in loads if vaddr <= strtab < vaddr + filesz), None)
                if base is None:
                    common.fail(f"ELF 문자열 표 위치를 찾지 못했어: {path.name}")
                for value in names:
                    handle.seek(base + value)
                    needed.append(handle.read(256).split(b"\0", 1)[0].decode("ascii", "replace"))
    return machine, needed


def check_elf(path, arch, label, rows):
    machine, needed = read_elf(path)
    expected = ARCHES[arch]["machine"]
    ok = machine == expected
    rows.append((label, f"ELF e_machine={machine} ({'맞음' if ok else '다름, 기대 ' + str(expected)})", ", ".join(needed) if path.suffix == ".node" else ""))
    if not ok:
        common.fail(f"{label} 의 아키텍처가 {arch}({ARCHES[arch]['name']})가 아니야: e_machine={machine}")


# ---------------------------------------------------------------------------
# Package inventory and tar and ar archives
# ---------------------------------------------------------------------------

def entries(root):
    """List entries under root as (relative POSIX path, path, 'dir'|'file', permissions). Reject symlinks and special files."""
    found = []
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            common.fail(f"꾸러미에 심볼릭 링크가 있어: {relative}")
        if path.is_dir():
            found.append((relative, path, "dir", 0o755))
        elif path.is_file():
            executable = bool(path.stat().st_mode & 0o111) or path.name in EXECUTABLES
            found.append((relative, path, "file", 0o755 if executable else 0o644))
        else:
            common.fail(f"꾸러미에 일반 파일이 아닌 항목이 있어: {relative}")
    return found


def tar_info(name, kind, mode, size, mtime, linkname=""):
    info = tarfile.TarInfo(name)
    info.type = {"dir": tarfile.DIRTYPE, "file": tarfile.REGTYPE, "link": tarfile.SYMTYPE}[kind]
    info.mode = mode
    info.size = size if kind == "file" else 0
    info.mtime = int(mtime)
    info.uid = info.gid = 0
    info.uname = info.gname = "root"
    info.linkname = linkname
    return info


def new_tar(stream, mtime):
    """Write a GNU tar.gz with a fixed gzip header timestamp. dpkg rejects Python's default PAX format."""
    gz = gzip.GzipFile(filename="", mode="wb", fileobj=stream, compresslevel=9, mtime=int(mtime))
    return tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT), gz


def add_entries(tar, prefix, items, mtime):
    for relative, path, kind, mode in items:
        name = f"{prefix}{relative}" + ("/" if kind == "dir" else "")
        info = tar_info(name, kind, mode, path.stat().st_size if kind == "file" else 0, mtime)
        if kind == "file":
            with path.open("rb") as handle:
                tar.addfile(info, handle)
        else:
            tar.addfile(info)


def add_bytes(tar, name, data, mode, mtime):
    tar.addfile(tar_info(name, "file", mode, len(data), mtime), io.BytesIO(data))


def ar_member(name, data, mtime):
    """Write a 60-byte ar header (name 16, time 12, uid 6, gid 6, mode 8, size 10, terminator "`\\n"). Pad odd lengths with one "\\n" byte."""
    header = f"{name:<16}{int(mtime):<12}{0:<6}{0:<6}{'100644':<8}{len(data):<10}`\n".encode("ascii")
    if len(header) != 60:
        common.fail(f"ar 머리 길이가 60이 아니야: {name}")
    return header + data + (b"\n" if len(data) % 2 else b"")


def build_deb(path, control_tar, data_tar, mtime):
    with path.open("xb") as output:
        output.write(b"!<arch>\n")
        for name, data in (("debian-binary", b"2.0\n"), ("control.tar.gz", control_tar), ("data.tar.gz", data_tar)):
            output.write(ar_member(name, data, mtime))


# ---------------------------------------------------------------------------
# Text files
# ---------------------------------------------------------------------------

def deb_version(version, release=None):
    """Start Debian versions with a digit and map the prerelease '-' to '~' so prereleases sort before stable versions.
    Append '+r<release>' when available to order releases of the same app version (0.1.0+r2 > 0.1.0+r1 > 0.1.0)."""
    converted = version.replace("-", "~")
    if not re.fullmatch(r"[0-9][A-Za-z0-9.+~]*", converted):
        common.fail(f"deb 판 형식으로 바꿀 수 없는 앱 버전이야: {version}")
    return converted if release is None else f"{converted}+r{release}"


ICON_SIZES = (16, 32, 48, 64, 128, 256, 512)


def icon_files():
    """Return (size, source path) for each hicolor PNG app icon (assets/icon/SOURCE.md)."""
    found = []
    for size in ICON_SIZES:
        path = ROOT / "assets" / "icon" / "generated" / "png" / f"{size}.png"
        if not path.is_file():
            common.fail(f"아이콘 파일이 없어: {path.relative_to(ROOT).as_posix()}. python3 scripts/make-icons.py 를 돌려.")
        found.append((size, path))
    return found


def desktop_entry(description=None, command=f"{INSTALL_DIR}/{PACKAGE}"):
    # For lair://, Exec uses the absolute install path plus --lair-link -- %u. Treat the first argument after -- as the URL
    # to prevent links from injecting app arguments. Menu launches leave %u empty, passing only "--lair-link --".
    return ("[Desktop Entry]\nType=Application\nName=Lair\n"
            f"Comment={description or 'Desktop app for AI coding agents'}\n"
            + ("" if description else "Comment[ko]=AI 코딩 에이전트용 데스크톱 앱\n") +
            f"Exec={command} --lair-link -- %u\nIcon={PACKAGE}\nTerminal=false\nCategories=Development;Utility;\n"
            "MimeType=x-scheme-handler/lair;\n")


def postinst_text():
    return ("#!/bin/sh\nset -e\n"
            "case \"$1\" in\n"
            "  configure)\n"
            f"    if [ -f {INSTALL_DIR}/chrome-sandbox ]; then\n"
            f"      chown root:root {INSTALL_DIR}/chrome-sandbox\n"
            f"      chmod 4755 {INSTALL_DIR}/chrome-sandbox\n"
            "    fi\n"
            "    command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true\n"
            # Refresh the MimeType cache to register lair:// immediately. Skip this on minimal systems without the tool.
            "    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true\n"
            "    ;;\n"
            "esac\n"
            "exit 0\n")


def engine_description_lines():
    """Wrap engine labels into control Description continuation lines of at most 80 characters with one leading space."""
    words = (", ".join(common.engine_labels()) + ".").split(" ")
    lines, current = [], ""
    for word in words:
        if current and len(" " + current + " " + word) > 80:
            lines.append(" " + current + "\n")
            current = word
        else:
            current = f"{current} {word}" if current else word
    lines.append(" " + current + "\n")
    return "".join(lines)


def control_text(package_version, arch, installed_kib, maintainer=MAINTAINER, description=None, homepage=None):
    return (f"Package: {PACKAGE}\nVersion: {package_version}\nArchitecture: {ARCHES[arch]['deb']}\nMaintainer: {maintainer}\n"
            f"Installed-Size: {installed_kib}\nDepends: {DEPENDS}\nRecommends: {RECOMMENDS}\n"
            f"Replaces: {OLD_PACKAGE}\nConflicts: {OLD_PACKAGE}\nProvides: {OLD_PACKAGE}\nSection: utils\nPriority: optional\n"
            + (f"Homepage: {homepage}\n" if homepage else "")
            + f"Description: {description or 'Desktop app for AI coding agents'}\n"
            " Lair runs AI coding engines installed on this computer:\n"
            + engine_description_lines()
            + " The app shows new versions with a download link, and remote input works\n"
            " only in X11 sessions.\n")


def readme_text(version, electron, runtime, arch, top):
    platforms = ELECTRON_PLATFORMS.format(version=electron)
    engines = ", ".join(common.engine_labels())
    return (
        f"Lair Linux {arch}\n\n"
        "지원 범위\n"
        f"- Linux {arch} (glibc). x64 .tar.gz 를 Ubuntu 24.04(GNOME, X11)에서 실행해 확인했습니다. AppImage(Ubuntu 24.04)와 .rpm(Rocky Linux 9·Fedora 43 컨테이너)은 가상 화면에서 실행해 확인했습니다. 그 밖의 설치 형식·CPU·배포판의 데스크톱 화면은 확인하지 않았습니다. 지원 운영체제 범위(앱 실행 환경 {electron} 기준): {platforms}\n"
        f"- 엔진: 아래 중 하나 이상을 이 컴퓨터에 설치하고 로그인해 두세요: {engines}. 지원하는 엔진 판은 앱의 첫 화면과 설정의 엔진 칸이 확인해 알려 줍니다. 앱은 엔진 로그인 정보를 담지 않습니다.\n"
        "- 음성 입력은 이 컴퓨터 안에서 처리합니다(모델은 설정의 음성 칸에서 받습니다). Vulkan 을 쓸 수 있는 GPU 가 없으면 x64 의 Whisper 모델은 CPU 로 받아써 느리고(AVX2 를 지원하는 CPU 필요) arm64 에서는 너무 느리니 Cohere 모델을 쓰세요. Whisper 의 GPU 사용과 arm64 의 Whisper·말소리 판별에는 libstdc++ 3.4.30(GCC 12) 이상이 필요합니다.\n"
        "- 갱신: .tar.gz 와 AppImage 는 앱 안에서 새 판을 받아 바꿔 끼우고, .deb 와 .rpm 은 앱이 새 판을 알리고 받기 링크를 보여 줍니다(아래 설치·갱신 절).\n"
        "- 원격 입력(원격 화면 조작)은 X11 세션에서만 됩니다. Wayland 는 확인하지 않아서 Wayland 에서는 보기만 됩니다.\n\n"
        "무결성 확인\n"
        "- 내려받은 주소 끝에 .sha256 을 붙인 주소에 같은 이름의 확인 파일이 있습니다.\n"
        "- 두 파일을 같은 폴더에 두고: sha256sum -c <파일 이름>.sha256 (OK 가 나오면 같습니다)\n"
        "- 또는 sha256sum <파일 이름> 으로 나온 값이 .sha256 파일의 값과 같은지 비교하세요. 다르면 열지 마세요.\n"
        "- 꾸러미 안 package-manifest.json 에 앱 파일별 해시와 공식 런타임의 출처·해시가 있습니다.\n\n"
        "설치(권장: .deb, Debian·Ubuntu 계열)\n"
        f"- sudo apt install ./{PACKAGE}_<버전>_<amd64|arm64>.deb\n"
        f"- 이전 이름의 꾸러미({OLD_PACKAGE})가 깔려 있으면 이 꾸러미가 대신합니다. 이전 실행 경로 {OLD_INSTALL_DIR}/{OLD_PACKAGE} 는 새 실행 파일로 가는 링크로 남습니다.\n"
        "- 설치할 때 chrome-sandbox 를 root 소유 4755 로 맞춥니다(Ubuntu 24.04 처럼 사용자 네임스페이스를 막는 배포판에서 샌드박스를 세우는 방법. 실제 배포판에서 .deb 설치로 확인하지는 않았습니다). "
        f"실행: 앱 메뉴의 Lair 또는 {INSTALL_DIR}/{PACKAGE}\n"
        "- Codex 격리(bubblewrap): 이 .deb 는 bubblewrap 을 권장 꾸러미로만 겁니다(필수 아님). Codex CLI 는 파일 작업을 bubblewrap(bwrap)으로 격리합니다. Ubuntu 24.04 처럼 사용자 네임스페이스를 막는 배포판에서는 배포판의 bwrap 전용 AppArmor 프로필이 필요할 수 있습니다. 앱 설정의 Codex 줄이 원인과 명령을 보여 줍니다.\n"
        "  앱은 시스템 보안 설정을 바꾸지 않습니다. 전역 제한 해제(sysctl)는 권하지 않습니다. 이것은 chrome-sandbox(앱 화면 격리)와 별개입니다.\n"
        "- 터미널 명령: /usr/bin/lair 가 설치됩니다. lair --help 로 사용법을 보세요. lair:// 링크 처리기도 이 .deb 의 .desktop 으로 등록됩니다.\n"
        f"- 제거: sudo apt remove {PACKAGE} (기록은 사용자 폴더에 남습니다)\n\n"
        "설치(.rpm, Fedora·RHEL·openSUSE 계열)\n"
        f"- sudo dnf install ./{PACKAGE}-<버전>-1.<x86_64|aarch64>.rpm  (openSUSE: sudo zypper install --allow-unsigned-rpm ./<파일 이름>)\n"
        "- 꾸러미에 GPG 서명이 없으니 설치 전에 해시를 확인하세요. Rocky Linux 9·Fedora 43 컨테이너에서만 설치·실행을 확인했습니다.\n"
        f"- {INSTALL_DIR} 에 설치되고 /usr/bin/lair 명령이 생깁니다.\n"
        "- 갱신: 앱이 새 판을 알리고 받기 링크를 보여 줍니다. 받은 파일의 해시를 확인하고, 앱을 끈 뒤 위 설치 명령으로 다시 설치하세요.\n"
        f"- 제거: sudo dnf remove {PACKAGE}  (openSUSE: sudo zypper remove {PACKAGE})\n\n"
        "설치(AppImage)\n"
        "- chmod +x Lair-linux-<x64|arm64>.AppImage 를 한 뒤 그 파일을 실행합니다. 설치 과정이 없고 lair 터미널 명령은 생기지 않습니다. 실행에는 FUSE(fusermount)가 필요합니다.\n"
        "- 권한 없는 사용자 네임스페이스가 필요합니다. 커널이나 AppArmor 가 막으면(Ubuntu 24.04 기본 설정 등) 시작하지 않으니 Ubuntu 에서는 .deb 를 쓰세요.\n"
        "- 갱신: 앱 안에서 새 판을 받아 이 파일을 바꿉니다. 제거: 파일을 지웁니다. 실제 배포판에서 확인하지 않았습니다.\n\n"
        "설치(.tar.gz, 배포판 무관)\n"
        f"1. 원하는 곳에 풉니다: tar -xzf <파일 이름>  (폴더 {top}/)\n"
        "2. 사용자 네임스페이스를 막는 배포판(Ubuntu 24.04 등)에서는 chrome-sandbox 가 root 소유 4755 여야 샌드박스가 섭니다. 1단계에서 푼 곳(폴더 안이 아니라 그 바깥)에서 한 번 실행하세요:\n"
        f"   sudo chown root:root {top}/chrome-sandbox\n"
        f"   sudo chmod 4755 {top}/chrome-sandbox\n"
        "   (root 소유가 된 chrome-sandbox 는 앱 폴더를 통째로 지울 때 함께 지워집니다. 폴더가 사용자 것이면 사용자가 지울 수 있습니다.)\n"
        f"3. 같은 곳에서 실행합니다: ./{top}/{PACKAGE}\n"
        f"- 터미널 명령은 ./{top}/resources/bin/lair 입니다. 앱 설정의 명령줄 절에서 ~/.local/bin/lair 링크와 lair:// 처리기를 만들 수 있습니다.\n"
        "- 샌드박스 옵션을 끄거나 root 계정으로 실행하는 방법은 권하지 않습니다.\n"
        "- 샌드박스를 못 세우는 환경이면 앱이 시작되지 않을 수 있습니다. 그때는 위 2단계를 먼저 확인하세요.\n"
        "- Codex 격리(bubblewrap): chrome-sandbox 와는 별개입니다. Codex CLI 는 파일 작업을 bubblewrap(bwrap)으로 격리하니 bubblewrap 이 깔려 있어야 합니다. Ubuntu 24.04 처럼 사용자 네임스페이스를 막는 배포판에서는 배포판의 bwrap 전용 AppArmor 프로필이 필요할 수 있습니다. 앱 설정의 Codex 줄이 원인과 명령을 보여 줍니다.\n"
        "  앱은 시스템 보안 설정을 바꾸지 않습니다. 전역 제한 해제(sysctl)는 권하지 않습니다.\n\n"
        "기록과 제거\n"
        "- 기록은 사용자 설정 폴더(보통 ~/.config 아래 Lair 데이터 폴더)에 저장합니다. 앱과 따로 있어서 앱을 지워도 남습니다.\n"
        "- 기록까지 지우려면 앱을 지운 뒤 그 폴더를 직접 지우세요.\n\n"
        "갱신\n"
        f"- .tar.gz: 앱이 새 판을 받아 확인한 뒤 바꿔 끼우고 다시 켭니다. 설치 폴더({top}/)의 부모 폴더에 쓸 수 있어야 합니다(못 쓰면 앱 안 갱신이 꺼지고 이유가 보입니다).\n"
        "  교체 뒤 옛 판은 같은 부모 폴더의 .lair-previous 에 남습니다.\n"
        "  chrome-sandbox 를 root 소유 4755 로 바꿔 뒀으면 Electron 판이 같은 새 판만 앱 안에서 바꿔 끼우고 그 권한을 그대로 잇습니다.\n"
        "  Electron 판이 바뀐 새 판이면 앱이 받기 링크를 보여 줍니다. 새 .tar.gz 를 받아 해시를 확인하고 위 설치 1~3단계로 다시 설치하세요.\n"
        "- .deb: 앱이 새 판을 알리고 받기 링크를 보여 줍니다(앱이 직접 설치하지는 않습니다). 받은 파일의 해시를 확인하고,\n"
        "  진행 중인 요청이 끝난 뒤 앱을 끄고(Lair 종료) 받은 폴더에서 sudo apt install ./<파일 이름> 로 다시 설치하세요.\n\n"
        f"이 꾸러미: Lair {version}, 코드 서명 없음.\n"
        f"공식 런타임: {runtime['archive_url']}\n공식 체크섬: {runtime['checksums_url']}\n"
        f"공식 포장 문서: {common.DOCUMENTATION}\n"
        "\n----------------------------------------------------------------\n\n"
        f"Lair Linux {arch}\n\n"
        "Supported\n"
        f"- Linux {arch} (glibc). The x64 .tar.gz was run and checked on Ubuntu 24.04 (GNOME, X11). The AppImage (Ubuntu 24.04) and the .rpm (Rocky Linux 9 and Fedora 43 containers) were run on a virtual display. Other install formats, CPUs and distribution desktops have not been checked. Supported OS range (app runtime {electron}): {platforms}\n"
        f"- Engines: install and sign in to at least one of these on this computer: {engines}. The first-run screen and the engine section in Settings check the supported engine versions. The app does not include engine sign-in data.\n"
        "- Voice input runs on this computer (download a model in the voice section of Settings). Without a GPU that supports Vulkan, Whisper models run slowly on the CPU on x64 (the CPU needs AVX2) and are too slow on arm64, so use a Cohere model. GPU use by Whisper, and Whisper and speech detection on arm64, need libstdc++ 3.4.30 (GCC 12) or later.\n"
        "- Updates: the .tar.gz and AppImage builds download and swap in new versions inside the app; the .deb and .rpm builds show new versions with a download link (see the install and update sections below).\n"
        "- Remote input (controlling the remote screen) works only in X11 sessions. Wayland has not been checked, so Wayland sessions are view-only.\n\n"
        "Verify the download\n"
        "- The checksum file has the same address as the download with .sha256 added.\n"
        "- With both files in the same folder: sha256sum -c <file name>.sha256 (OK means they match)\n"
        "- Or compare the value printed by sha256sum <file name> with the one in the .sha256 file. If it differs, do not open the file.\n"
        "- package-manifest.json in the package lists the hash of every app file and the source and hash of the official runtime.\n\n"
        "Install (recommended: .deb, Debian and Ubuntu family)\n"
        f"- sudo apt install ./{PACKAGE}_<version>_<amd64|arm64>.deb\n"
        f"- If the package under the earlier name ({OLD_PACKAGE}) is installed, this package replaces it. The earlier executable path {OLD_INSTALL_DIR}/{OLD_PACKAGE} remains as a link to the new executable.\n"
        "- Installing sets chrome-sandbox to root-owned 4755 (how the sandbox starts on distributions that restrict user namespaces, such as Ubuntu 24.04; not yet checked by installing the .deb on a real distribution). "
        f"Run: Lair in the app menu, or {INSTALL_DIR}/{PACKAGE}\n"
        "- Codex isolation (bubblewrap): this .deb only recommends bubblewrap (not required). Codex CLI isolates file work with bubblewrap (bwrap). Distributions that restrict user namespaces, such as Ubuntu 24.04, may need the distribution's AppArmor profile for bwrap. The Codex row in the app settings shows the cause and the command.\n"
        "  The app does not change system security settings. Lifting the restriction globally (sysctl) is not recommended. This is separate from chrome-sandbox (app screen isolation).\n"
        "- Terminal command: /usr/bin/lair is installed. Run lair --help for usage. The lair:// link handler is also registered by this .deb's .desktop file.\n"
        f"- Remove: sudo apt remove {PACKAGE} (records stay in your user folder)\n\n"
        "Install (.rpm, Fedora, RHEL and openSUSE family)\n"
        f"- sudo dnf install ./{PACKAGE}-<version>-1.<x86_64|aarch64>.rpm  (openSUSE: sudo zypper install --allow-unsigned-rpm ./<file name>)\n"
        "- The package has no GPG signature, so verify its hash before installing. It was installed and run only in Rocky Linux 9 and Fedora 43 containers.\n"
        f"- It installs to {INSTALL_DIR} and adds the /usr/bin/lair command.\n"
        "- Update: the app announces the new version and shows a download link. Verify the downloaded file's hash, quit the app, and reinstall with the install command above.\n"
        f"- Remove: sudo dnf remove {PACKAGE}  (openSUSE: sudo zypper remove {PACKAGE})\n\n"
        "Install (AppImage)\n"
        "- Run chmod +x Lair-linux-<x64|arm64>.AppImage and then run that file. There is no install step and no lair terminal command. Running it needs FUSE (fusermount).\n"
        "- It needs unprivileged user namespaces. If the kernel or AppArmor forbids them (the Ubuntu 24.04 default, for example), it does not start; on Ubuntu use the .deb.\n"
        "- Update: the app downloads the new version and replaces this file. Remove: delete the file. It has not been checked on a real distribution.\n\n"
        "Install (.tar.gz, any distribution)\n"
        f"1. Extract it where you want: tar -xzf <file name>  (folder {top}/)\n"
        "2. On distributions that restrict user namespaces (Ubuntu 24.04 and others), chrome-sandbox must be root-owned 4755 for the sandbox to start. Run once from where you extracted in step 1 (outside the folder, not inside it):\n"
        f"   sudo chown root:root {top}/chrome-sandbox\n"
        f"   sudo chmod 4755 {top}/chrome-sandbox\n"
        "   (A root-owned chrome-sandbox is removed together when you delete the whole app folder. If the folder is yours, you can delete it.)\n"
        f"3. Run from the same place: ./{top}/{PACKAGE}\n"
        f"- The terminal command is ./{top}/resources/bin/lair. The command line section of the app settings can create the ~/.local/bin/lair link and the lair:// handler.\n"
        "- Turning off the sandbox option or running as root is not recommended.\n"
        "- If the sandbox cannot start, the app may not start. Check step 2 above first.\n"
        "- Codex isolation (bubblewrap): separate from chrome-sandbox. Codex CLI isolates file work with bubblewrap (bwrap), so bubblewrap must be installed. Distributions that restrict user namespaces, such as Ubuntu 24.04, may need the distribution's AppArmor profile for bwrap. The Codex row in the app settings shows the cause and the command.\n"
        "  The app does not change system security settings. Lifting the restriction globally (sysctl) is not recommended.\n\n"
        "Records and removal\n"
        "- Records are saved in your user settings folder (usually the Lair data folder under ~/.config). They are kept apart from the app and remain after the app is removed.\n"
        "- To delete the records too, remove the app and then delete that folder yourself.\n\n"
        "Updates\n"
        f"- .tar.gz: the app downloads and verifies the new version, swaps it in, and restarts. The parent folder of the install folder ({top}/) must be writable (if not, in-app updates are turned off and the reason is shown).\n"
        "  After the swap, the old version stays in .lair-previous in the same parent folder.\n"
        "  If you made chrome-sandbox root-owned 4755, only new versions with the same Electron version are swapped in inside the app, keeping that permission.\n"
        "  If a new version changes the Electron version, the app shows a download link. Download the new .tar.gz, verify its hash, and reinstall with install steps 1-3 above.\n"
        "- .deb: the app announces the new version and shows a download link (it does not install it itself). Verify the downloaded file's hash,\n"
        "  then after running requests finish, quit the app (Quit Lair) and reinstall from the download folder with sudo apt install ./<file name>.\n\n"
        f"This package: Lair {version}, not code-signed.\n"
        f"Official runtime: {runtime['archive_url']}\nOfficial checksums: {runtime['checksums_url']}\n"
        f"Official packaging docs: {common.DOCUMENTATION}\n"
    )


# ---------------------------------------------------------------------------
# Read back and verify
# ---------------------------------------------------------------------------

def read_ar(data):
    """Read an ar archive into [(name, contents)]. Reject malformed headers."""
    if data[:8] != b"!<arch>\n":
        common.fail(".deb 전역 머리가 \"!<arch>\\n\"이 아니야.")
    position = 8
    members = []
    while position < len(data):
        header = data[position:position + 60]
        if len(header) != 60 or header[58:60] != b"`\n":
            common.fail(".deb ar 항목 머리가 규격(60바이트, 끝 \"`\\n\")과 달라.")
        name = header[0:16].decode("ascii").rstrip()
        mtime, uid, gid, mode, size = (header[a:b].decode("ascii").strip() for a, b in ((16, 28), (28, 34), (34, 40), (40, 48), (48, 58)))
        if not (mtime.isdigit() and uid == "0" and gid == "0" and mode == "100644" and size.isdigit()):
            common.fail(f".deb ar 항목 {name} 의 시각·소유자·모드·크기 칸이 이상해.")
        position += 60
        content = data[position:position + int(size)]
        if len(content) != int(size):
            common.fail(f".deb ar 항목 {name} 이 잘렸어.")
        position += int(size)
        if int(size) % 2:
            if data[position:position + 1] != b"\n":
                common.fail(f".deb ar 항목 {name} 의 홀수 길이 채움 바이트가 없어.")
            position += 1
        members.append((name, content))
    return members


def verify_deb(path, arch, package_version, staged_files, rows, natives):
    data = path.read_bytes()
    members = read_ar(data)
    if [name for name, _ in members] != ["debian-binary", "control.tar.gz", "data.tar.gz"]:
        common.fail(f".deb ar 항목 순서가 달라: {[name for name, _ in members]}")
    if members[0][1] != b"2.0\n":
        common.fail(".deb debian-binary 내용이 \"2.0\\n\"이 아니야.")
    problems = []
    for label, blob in (("control", members[1][1]), ("data", members[2][1])):
        raw = gzip.decompress(blob)
        if raw[257:265] != b"ustar  \0":
            problems.append(f"{label}.tar 가 GNU 형식이 아니야")
    control_tar = tarfile.open(fileobj=io.BytesIO(members[1][1]), mode="r:gz")
    data_tar = tarfile.open(fileobj=io.BytesIO(members[2][1]), mode="r:gz")
    for label, archive in (("control", control_tar), ("data", data_tar)):
        for member in archive.getmembers():
            # tarfile strips the trailing slash from the top-level "./" directory and returns ".".
            if member.name != "." and not member.name.startswith("./"):
                problems.append(f"{label} 경로가 ./ 로 시작하지 않아: {member.name}")
            if (member.uid, member.gid, member.uname, member.gname) != (0, 0, "root", "root"):
                problems.append(f"{label} 소유자가 root:root 가 아니야: {member.name}")
            if member.isdir() and (member.mode & 0o7777) != 0o755:
                problems.append(f"{label} 폴더 권한이 0755 가 아니야: {member.name}")
    control_members = {member.name: member for member in control_tar.getmembers()}
    for name, mode in (("./control", 0o644), ("./md5sums", 0o644), ("./postinst", 0o755)):
        entry = control_members.get(name)
        if entry is None or (entry.mode & 0o7777) != mode:
            problems.append(f"control.tar.gz 의 {name} 이 없거나 권한이 {oct(mode)} 가 아니야")
    control = control_tar.extractfile("./control").read().decode("utf-8")
    fields = dict(re.findall(r"^([A-Za-z-]+): (.*)$", control, re.M))
    for key, expected in (("Package", PACKAGE), ("Version", package_version), ("Architecture", ARCHES[arch]["deb"]),
                          ("Depends", DEPENDS), ("Recommends", RECOMMENDS), ("Priority", "optional"),
                          ("Replaces", OLD_PACKAGE), ("Conflicts", OLD_PACKAGE), ("Provides", OLD_PACKAGE)):
        if fields.get(key) != expected:
            problems.append(f"control {key} 이 기대와 달라: {fields.get(key)!r}")
    for key in ("Maintainer", "Section", "Description"):
        if not fields.get(key):
            problems.append(f"control {key} 이 비었어")
    if not re.fullmatch(r"[0-9]+", fields.get("Installed-Size", "")):
        problems.append("control Installed-Size 가 정수가 아니야")
    if not control_tar.extractfile("./postinst").read().startswith(b"#!/bin/sh\nset -e\n"):
        problems.append("postinst 머리가 #!/bin/sh, set -e 가 아니야")
    data_members = {member.name: member for member in data_tar.getmembers()}
    # Only the CLI wrapper can claim /usr/bin/lair. Link the old executable path to the new desktop binary.
    old_link = data_members.get(f"./opt/{OLD_PACKAGE}/{OLD_PACKAGE}")
    if old_link is None or not old_link.issym() or old_link.linkname != f"{INSTALL_DIR}/{PACKAGE}":
        problems.append(f"./opt/{OLD_PACKAGE}/{OLD_PACKAGE} 가 {INSTALL_DIR}/{PACKAGE} 로 가는 심볼릭 링크가 아니야")
    cli_link = data_members.get(f"./usr/bin/{CLI_COMMAND}")
    if cli_link is None or not cli_link.issym() or cli_link.linkname != CLI_SHELL_PATH:
        problems.append(f"./usr/bin/{CLI_COMMAND} 가 {CLI_SHELL_PATH} 로 가는 심볼릭 링크가 아니야")
    shell = data_members.get(f"./opt/{PACKAGE}/resources/bin/{CLI_COMMAND}")
    if shell is None or not shell.mode & 0o111:
        problems.append(f"resources/bin/{CLI_COMMAND} 껍데기가 없거나 실행 비트가 없어")
    desktop = data_members.get(f"./usr/share/applications/{DESKTOP_FILE}")
    desktop_text = data_tar.extractfile(desktop).read() if desktop is not None else b""
    if desktop is None or f"Icon={PACKAGE}\n".encode() not in desktop_text:
        problems.append(f"{DESKTOP_FILE} 이 없거나 Icon={PACKAGE} 줄이 없어")
    # Check the absolute Exec path with --lair-link -- %u and the lair handler in MimeType.
    if f"Exec={INSTALL_DIR}/{PACKAGE} --lair-link -- %u\n".encode() not in desktop_text or b"MimeType=x-scheme-handler/lair;\n" not in desktop_text:
        problems.append(f"{DESKTOP_FILE} 의 Exec(--lair-link -- %u) 또는 MimeType(x-scheme-handler/lair) 줄이 없어")
    if b"update-desktop-database" not in control_tar.extractfile("./postinst").read():
        problems.append("postinst 에 update-desktop-database 호출이 없어")
    if f"./usr/share/icons/hicolor/256x256/apps/{PACKAGE}.png" not in data_members:
        problems.append("hicolor 256x256 아이콘이 없어")
    kind = data_members.get(f"./opt/{PACKAGE}/{INSTALL_KIND}")
    if kind is None or not kind.isreg() or (kind.mode & 0o7777) != 0o644 or data_tar.extractfile(kind).read() != b"deb\n":
        problems.append(f"./opt/{PACKAGE}/{INSTALL_KIND} 가 없거나 권한 0644·내용 \"deb\" 가 아니야")
    sums = {}
    for line in control_tar.extractfile("./md5sums").read().decode("utf-8").splitlines():
        digest, _, name = line.partition("  ")
        sums[name] = digest
    regular = [member for member in data_tar.getmembers() if member.isreg()]
    if set(sums) != {member.name[2:] for member in regular}:
        problems.append("md5sums 목록이 data 의 일반 파일과 달라")
    for member in regular:
        content = data_tar.extractfile(member).read()
        if sums.get(member.name[2:]) != hashlib.md5(content).hexdigest():
            problems.append(f"md5sums 값이 달라: {member.name}")
            break
    for relative, mode in staged_files:
        member = data_members.get(f"./opt/{PACKAGE}/{relative}")
        if member is None:
            problems.append(f"data 에 파일이 없어: {relative}")
        elif relative in natives and (not member.isreg() or not member.size):
            problems.append(f"data 의 필수 네이티브 부품이 일반 파일이 아니거나 비어 있어: {relative}")
        elif (member.mode & 0o7777) != mode:
            problems.append(f"data 권한이 달라: {relative} {oct(member.mode)} != {oct(mode)}")
        if len(problems) > 20:
            break
    for must in (PACKAGE, "chrome-sandbox", "chrome_crashpad_handler"):
        member = data_members.get(f"./opt/{PACKAGE}/{must}")
        if member is None or not member.mode & 0o111:
            problems.append(f"{must} 에 실행 비트가 없어")
    rows.append((path.name, f"ar 순서·control·data 소유자·권한·링크 검사 {'통과' if not problems else '실패'}", f"항목 {len(data_members)}개"))
    if problems:
        common.fail(".deb 다시 읽기 검사 실패:\n" + "\n".join(f"- {item}" for item in problems[:20]))


# ---------------------------------------------------------------------------
# Optional formats: .rpm and AppImage
# ---------------------------------------------------------------------------

def run_tool(command, env=None):
    result = subprocess.run(command, capture_output=True, text=True, errors="replace", env=env)
    if result.returncode != 0:
        common.fail(f"{Path(command[0]).name} 실패(종료 코드 {result.returncode}):\n{(result.stderr or result.stdout).strip()[-3000:]}")
    return result.stdout


def require_tools(rpm, appimage):
    needed = ([("rpmbuild", "brew install rpm"), (BSDTAR, "bsdtar 설치")] if rpm else []) \
        + ([("mksquashfs", "brew install squashfs"), ("unsquashfs", "brew install squashfs")] if appimage else [])
    missing = [f"- {tool} ({hint})" for tool, hint in needed if shutil.which(tool) is None]
    if missing:
        common.fail("필요한 도구가 없어. 설치한 뒤 다시 실행해 줘:\n" + "\n".join(missing))


def rpm_path(path):
    """Quote a %files path. Reject characters that rpm would read as quoting or glob syntax."""
    if any(char in '"\\*?[]{}' or ord(char) < 32 for char in path):
        common.fail(f"rpm %files 에 적을 수 없는 파일 이름이야: {path!r}")
    return '"' + path.replace("%", "%%") + '"'


def rpm_spec_text(payload, items, package_version, maintainer, description, homepage):
    def owned(path, mode, directory=False):
        return ("%dir " if directory else "") + f"%attr({mode:04o},root,root) {rpm_path(path)}"

    files = ["%defattr(-,root,root,-)", owned(INSTALL_DIR, 0o755, True)]
    for relative, _path, kind, mode in items:
        # There is no postinst step for .rpm: the package itself records the setuid bit.
        files.append(owned(f"{INSTALL_DIR}/{relative}", 0o4755 if relative == "chrome-sandbox" else mode, kind == "dir"))
    files.append(owned(f"{INSTALL_DIR}/{INSTALL_KIND}", 0o644))
    files.append(rpm_path(f"/usr/bin/{CLI_COMMAND}"))
    files.append(owned(f"/usr/share/applications/{DESKTOP_FILE}", 0o644))
    files += [owned(f"/usr/share/icons/hicolor/{size}x{size}/apps/{PACKAGE}.png", 0o644) for size, _ in icon_files()]
    refresh = ("command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || :\n"
               "command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || :\n"
               "exit 0\n")
    escape = lambda text: text.replace("%", "%%")
    summary = description or "Desktop app for AI coding agents"
    return (
        # Ship the runtime bytes as they are: no stripping, brp scripts, build-id links or debug packages.
        "%global debug_package %{nil}\n%global __os_install_post %{nil}\n%global __arch_install_post %{nil}\n"
        "%global _build_id_links none\n\n"
        f"Name: {PACKAGE}\nVersion: {package_version}\nRelease: 1\nSummary: {escape(summary)}\nLicense: Apache-2.0\n"
        + (f"URL: {escape(homepage)}\n" if homepage else "")
        + (f"Packager: {escape(maintainer)}\n" if maintainer else "")
        + "AutoReqProv: no\n"
        + "".join(f"Requires: {capability}\n" for capability in RPM_REQUIRES)
        + f"Recommends: {RECOMMENDS}\n\n"
        "%description\nLair runs AI coding engines installed on this computer:\n"
        + escape("".join(line[1:] for line in engine_description_lines().splitlines(keepends=True)))
        + "The app shows new versions with a download link, and remote input works\n"
        "only in X11 sessions.\n\n"
        f'%install\nmkdir -p "%{{buildroot}}"\ncp -a {rpm_path(str(payload) + "/.")} "%{{buildroot}}/"\n\n'
        f"%post\n{refresh}\n%postun\n{refresh}\n"
        "%files\n" + "\n".join(files) + "\n"
    )


def build_rpm(path, arch, run_directory, stage, items, package_version, args):
    work = run_directory / f"rpmbuild-{arch}"
    # rpmbuild does not handle whitespace in its build paths. TMPDIR can contain it too, so fall back to /tmp.
    if re.search(r"\s", str(work)):
        work = Path(tempfile.mkdtemp(prefix="lair-rpm-", dir="/tmp"))
    else:
        work.mkdir()
    try:
        payload = work / "payload"
        shutil.copytree(stage, payload / INSTALL_DIR.lstrip("/"))
        (payload / INSTALL_DIR.lstrip("/") / INSTALL_KIND).write_bytes(b"rpm\n")
        (payload / "usr" / "bin").mkdir(parents=True)
        os.symlink(CLI_SHELL_PATH, payload / "usr" / "bin" / CLI_COMMAND)
        applications = payload / "usr" / "share" / "applications"
        applications.mkdir(parents=True)
        (applications / DESKTOP_FILE).write_bytes(desktop_entry(args.description).encode("utf-8"))
        for size, icon_path in icon_files():
            icons = payload / "usr" / "share" / "icons" / "hicolor" / f"{size}x{size}" / "apps"
            icons.mkdir(parents=True)
            shutil.copyfile(icon_path, icons / f"{PACKAGE}.png")
        spec = work / f"{PACKAGE}.spec"
        common.write_new(spec, rpm_spec_text(payload, items, package_version, args.maintainer, args.description, args.homepage))
        topdir = work / "top"
        command = ["rpmbuild", "-bb", "--target", f"{ARCHES[arch]['rpm']}-linux"]
        for macro in (f"_topdir {topdir}", f"_rpmdir {topdir / 'RPMS'}", "_rpmformat 4", "_binary_payload w9.gzdio",
                      # Do not record this machine's host name in the package.
                      "_buildhost localhost"):
            command += ["--define", macro]
        run_tool([*command, str(spec)])
        built = sorted((topdir / "RPMS").rglob("*.rpm"))
        if len(built) != 1:
            common.fail(f"rpmbuild 결과가 하나가 아니야: {[item.name for item in built]}")
        shutil.move(str(built[0]), str(path))
    finally:
        shutil.rmtree(work)


def verify_rpm(path, natives, rows):
    """Read the .rpm back with bsdtar: required files, modes, the CLI link and the install-kind marker."""
    env = {**os.environ, "LC_ALL": "C"}
    members = {}
    for line in run_tool([BSDTAR, "-tvf", str(path)], env).splitlines():
        parts = line.split(None, 8)
        if len(parts) == 9:
            name, _, link = parts[8].partition(" -> ")
            members[name] = (parts[0], int(parts[4]), link)
    problems = []
    for relative in (PACKAGE, "chrome-sandbox", "chrome_crashpad_handler", f"resources/bin/{CLI_COMMAND}", INSTALL_KIND, *natives):
        mode, size, _ = members.get(f".{INSTALL_DIR}/{relative}", ("", 0, ""))
        if not mode.startswith("-") or not size:
            problems.append(f"필수 파일이 없거나 비어 있어: {relative}")
        elif relative in (PACKAGE, "chrome_crashpad_handler", f"resources/bin/{CLI_COMMAND}") and mode[3] != "x":
            problems.append(f"실행 비트가 없어: {relative}")
        elif relative == "chrome-sandbox" and mode != "-rwsr-xr-x":
            problems.append(f"chrome-sandbox 권한이 4755 가 아니야: {mode}")
    cli = members.get(f"./usr/bin/{CLI_COMMAND}", ("", 0, ""))
    if not cli[0].startswith("l") or cli[2] != CLI_SHELL_PATH:
        problems.append(f"./usr/bin/{CLI_COMMAND} 가 {CLI_SHELL_PATH} 로 가는 심볼릭 링크가 아니야")
    if f"./usr/share/applications/{DESKTOP_FILE}" not in members:
        problems.append(f"{DESKTOP_FILE} 이 없어")
    if not problems and run_tool([BSDTAR, "-xOf", str(path), f".{INSTALL_DIR}/{INSTALL_KIND}"], env) != "rpm\n":
        problems.append(f"{INSTALL_KIND} 내용이 \"rpm\" 이 아니야")
    rows.append((path.name, f"필수 파일·권한·링크 다시 읽기 {'통과' if not problems else '실패'}", f"항목 {len(members)}개"))
    if problems:
        common.fail(".rpm 다시 읽기 검사 실패:\n" + "\n".join(f"- {item}" for item in problems[:20]))


def elf_end(path):
    """Return where the ELF file's section header table ends. The AppImage runtime looks for its squashfs there."""
    with path.open("rb") as handle:
        head = handle.read(64)
    if len(head) != 64 or head[:4] != b"\x7fELF" or head[4] != 2 or head[5] != 1:
        common.fail(f"64비트 리틀엔디언 ELF 가 아니야: {path.name}")
    shoff = struct.unpack_from("<Q", head, 40)[0]
    shentsize, shnum = struct.unpack_from("<HH", head, 58)
    return shoff + shentsize * shnum


def appimage_runtime(cache, arch):
    name, expected = APPIMAGE_RUNTIMES[arch]
    url = f"{APPIMAGE_RUNTIME_REPOSITORY}/releases/download/{APPIMAGE_RUNTIME_VERSION}/{name}"
    path = cache / name
    common.cached_download(url, path)
    actual = common.digest(path)
    if actual != expected:
        common.fail(f"고정한 SHA-256과 AppImage 런타임이 달라 사용을 중단했어: {path}\n캐시를 자동으로 덮어쓰지 않았어.")
    if elf_end(path) != path.stat().st_size:
        common.fail(f"AppImage 런타임의 ELF 끝이 파일 크기와 달라: {path}")
    return path, {"name": name, "version": APPIMAGE_RUNTIME_VERSION, "url": url, "sha256": actual,
                  "bytes": path.stat().st_size, "license": "MIT, with statically linked libraries (libfuse LGPL-2.1)",
                  "notice": APPIMAGE_RUNTIME_NOTICE, "source": APPIMAGE_RUNTIME_REPOSITORY}


# Start only where Chromium can build its sandbox from user namespaces. An AppImage cannot carry a setuid chrome-sandbox,
# and the app is never started with --no-sandbox on the user's behalf.
APPRUN = """#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
if [ -z "${ELECTRON_RUN_AS_NODE:-}" ]; then
    sandbox_off=
    for argument do
        [ "$argument" != --no-sandbox ] || sandbox_off=1
    done
    if [ -z "$sandbox_off" ] && command -v unshare >/dev/null 2>&1 && ! unshare -Ur true >/dev/null 2>&1; then
        message='Lair 를 시작할 수 없습니다. 커널 또는 AppArmor 가 권한 없는 사용자 네임스페이스를 막아 샌드박스를 만들 수 없습니다. Ubuntu 에서는 .deb 를 설치해 주세요.
Lair cannot start. The kernel or AppArmor forbids unprivileged user namespaces, so the sandbox cannot start. On Ubuntu, install the .deb.'
        printf '%s\\n' "$message" >&2
        if command -v notify-send >/dev/null 2>&1; then
            notify-send Lair "$message" >/dev/null 2>&1
        fi
        exit 1
    fi
fi
# The runtime exports ARGV0, which zsh would pass as argv[0] to every command run from the app.
unset ARGV0
exec "$here/lair" "$@"
"""


def build_appimage(path, arch, run_directory, stage, manifest, runtime_path, runtime_info, description):
    appdir = run_directory / f"appdir-{arch}"
    shutil.copytree(stage, appdir)
    (appdir / "AppRun").write_bytes(APPRUN.encode("utf-8"))
    (appdir / "AppRun").chmod(0o755)
    (appdir / f"{PACKAGE}.desktop").write_bytes(desktop_entry(description, PACKAGE).encode("utf-8"))
    icon = dict(icon_files())[256]
    for name in (f"{PACKAGE}.png", ".DirIcon"):
        shutil.copyfile(icon, appdir / name)
    shutil.copyfile(ROOT / "licenses/appimage-runtime-NOTICE.txt", appdir / APPIMAGE_RUNTIME_NOTICE)
    (appdir / "package-manifest.json").unlink()
    common.write_new(appdir / "package-manifest.json", common.json_text({**manifest, "appimage_runtime": runtime_info}))
    appdir.chmod(0o755)
    for _relative, entry, _kind, mode in entries(appdir):
        entry.chmod(mode)
    image = run_directory / f"appdir-{arch}.squashfs"
    run_tool(["mksquashfs", str(appdir), str(image), "-root-owned", "-noappend", "-no-xattrs", "-comp", "zstd", "-no-progress"])
    with path.open("xb") as output:
        for part in (runtime_path, image):
            with part.open("rb") as handle:
                shutil.copyfileobj(handle, output, common.CHUNK)
    path.chmod(0o755)
    image.unlink()
    shutil.rmtree(appdir)


def verify_appimage(path, offset, natives, rows):
    """Read the squashfs behind the runtime back with unsquashfs."""
    listing = run_tool(["unsquashfs", "-o", str(offset), "-ll", str(path)], {**os.environ, "LC_ALL": "C"})
    members = {}
    for line in listing.splitlines():
        parts = line.split(None, 5)
        if len(parts) == 6 and parts[5].startswith("squashfs-root/") and parts[2].isdigit():
            members[parts[5].removeprefix("squashfs-root/")] = (parts[0], int(parts[2]))
    problems = []
    executables = ("AppRun", PACKAGE, "chrome_crashpad_handler", f"resources/bin/{CLI_COMMAND}")
    for relative in (*executables, "chrome-sandbox", f"{PACKAGE}.desktop", f"{PACKAGE}.png", ".DirIcon", APPIMAGE_RUNTIME_NOTICE, "resources/app/build.json", *natives):
        mode, size = members.get(relative, ("", 0))
        if not mode.startswith("-") or not size:
            problems.append(f"필수 파일이 없거나 비어 있어: {relative}")
        elif relative in executables and mode[3] != "x":
            problems.append(f"실행 비트가 없어: {relative}")
    if INSTALL_KIND in members:
        problems.append(f"{INSTALL_KIND} 가 있어(앱이 링크 모드가 돼)")
    rows.append((path.name, f"squashfs 필수 파일·실행 비트 다시 읽기 {'통과' if not problems else '실패'}", f"항목 {len(members)}개"))
    if problems:
        common.fail("AppImage 다시 읽기 검사 실패:\n" + "\n".join(f"- {item}" for item in problems[:20]))


def print_table(rows):
    print("확인표")
    for label, result, extra in rows:
        print(f"- {label}: {result}" + (f" | DT_NEEDED: {extra}" if extra else ""))


# ---------------------------------------------------------------------------

def stage_app(arch, archive, run_directory, version, tag, settings, source_hashes, built_hashes, rows):
    """Stage the runtime, app files, native modules and notices. Return <run>/stage-<arch>/lair and the app file hash."""
    stage_root = run_directory / f"stage-{arch}"
    stage = stage_root / PACKAGE
    stage.mkdir(parents=True, exist_ok=False)
    common.extract_runtime(archive, stage)
    executable = stage / "electron"
    common.regular(executable)
    renamed = stage / PACKAGE
    if renamed.exists() or renamed.is_symlink():
        common.fail(f"실행 파일 이름이 이미 사용 중이야: {renamed}")
    executable.rename(renamed)
    renamed.chmod(0o755)
    if not (stage / "chrome-sandbox").is_file():
        common.fail("런타임에서 chrome-sandbox 를 찾지 못했어.")
    app = stage / "resources" / "app"
    app.mkdir(parents=True, exist_ok=False)
    app_hashes = {}
    for relative_path in (*common.DIST, *common.terminal_files(), *common.web_files(), *common.documents_files(f"linux-{arch}"), *common.computer_files(f"linux-{arch}")):
        source = ROOT / relative_path
        target = app / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as incoming, target.open("xb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, common.CHUNK)
        actual = common.digest(target)
        if actual != built_hashes[relative_path]:
            common.fail("포장 도중 빌드 파일이 바뀌었어. 이 결과는 사용하지 말고 다시 포장해 줘.")
        app_hashes[relative_path] = actual
    # Linux terminal pane module (node-pty linux-<arch>/pty.node).
    for relative_path, source in common.pty_natives(f"linux-{arch}"):
        target = app / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        app_hashes[relative_path] = common.digest(target)
        if app_hashes[relative_path] != common.digest(source):
            common.fail(f"터미널 부품을 복사하는 도중 내용이 바뀌었어: {relative_path}")
    # Remote input module (robotjs linux-<arch>, originally node.napi.glibc.node).
    relative_path, source = robotjs_native(arch)
    target = app / relative_path
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)
    app_hashes[relative_path] = common.digest(target)
    if app_hashes[relative_path] != common.digest(source):
        common.fail(f"원격 화면 부품을 복사하는 도중 내용이 바뀌었어: {relative_path}")
    # On-device speech: whisper.node builds, Vulkan first, then CPU (vendored AVX2 on x64). transcribe.cpp follows the source notices below.
    speech_cache = ROOT / "artifacts" / "cache" / f"whisper-node-{common.WHISPER_NODE}"
    speech_cache.mkdir(parents=True, exist_ok=True)
    common.install_speech(app, common.speech_natives(speech_cache, f"linux-{arch}"), app_hashes)
    # The CLI wrapper (resources/bin/lair) sits outside the app directory. Record its hash in cli_shell_sha256 separately from app_sha256.
    common.install_cli_shell(stage / "resources", CLI_COMMAND, app_hashes)
    minimal = {"name": "lair-next", "productName": "Lair", "version": version,
               "license": "Apache-2.0", "private": True, "main": "dist/desktop/main.cjs"}
    common.write_new(app / "package.json", common.json_text(minimal))
    shutil.copyfile(ROOT / "NOTICE", app / "NOTICE")
    app_hashes["NOTICE"] = common.digest(app / "NOTICE")
    if app_hashes["NOTICE"] != common.digest(ROOT / "NOTICE"):
        common.fail("앱 NOTICE 파일을 복사하는 도중 내용이 바뀌었어.")
    shutil.copyfile(ROOT / "LICENSE", app / "LICENSE")
    app_hashes["LICENSE"] = common.digest(app / "LICENSE")
    if app_hashes["LICENSE"] != common.digest(ROOT / "LICENSE"):
        common.fail("앱 라이선스 파일을 복사하는 도중 내용이 바뀌었어.")
    app_hashes["package.json"] = common.digest(app / "package.json")
    common.install_source_notices(app, app_hashes)
    speech_notices, _sizes = common.install_transcribe(app, f"linux-{arch}", app_hashes, built_hashes)
    notices = (*common.THIRD_PARTY_NOTICE_ENTRIES, *speech_notices)
    notice_hashes = {path: app_hashes[path] for path in common.third_party_notice_paths(notices) if path in app_hashes}
    missing = [path for path in common.third_party_notice_paths(notices) if path not in notice_hashes]
    if missing:
        common.fail("꾸러미에 실을 제삼자 고지가 빠졌어:\n" + "\n".join(f"- {path}" for path in missing))
    app_hashes["THIRD-PARTY-NOTICES.txt"] = common.write_third_party_notices_index(app, notices)
    common.write_new(app / "build.json", common.json_text(common.build_info_value(tag, settings)))
    app_hashes["build.json"] = common.digest(app / "build.json")
    # Check each ELF file's architecture.
    check_elf(renamed, arch, f"{arch} {PACKAGE}", rows)
    for relative_path in sorted(path for path in app_hashes if path.endswith(("/pty.node", "/robotjs.node", "/index.node", "-linux-x64.node", "-linux-arm64.node"))):
        check_elf(app / relative_path, arch, f"{arch} {relative_path.rsplit('/', 1)[-1]}", rows)
    return stage_root, stage, app_hashes, notice_hashes, minimal


def main():
    parser = argparse.ArgumentParser(description="Lair Linux 개발판(.deb·.tar.gz, 선택하면 .rpm·AppImage) 포장")
    parser.add_argument("--arch", action="append", choices=sorted(ARCHES), help="x64 또는 arm64(여러 번 줄 수 있고, 기본은 둘 다)")
    parser.add_argument("--skip-deb", action="store_true", help=".deb 를 만들지 않는다")
    parser.add_argument("--skip-tar", action="store_true", help=".tar.gz 를 만들지 않는다")
    parser.add_argument("--rpm", action="store_true", help=".rpm 도 만든다(rpmbuild 필요)")
    parser.add_argument("--appimage", action="store_true", help="AppImage 도 만든다(mksquashfs·unsquashfs 필요)")
    parser.add_argument("--release-version", help="출시할 앱 버전. package.json과 일치해야 하며 maintainer·description을 함께 지정한다")
    parser.add_argument("--maintainer", help="출시 담당자: 이름 <이메일>")
    parser.add_argument("--description", help="출시용 한 줄 패키지 설명")
    parser.add_argument("--homepage", help="출시 안내 HTTPS 주소")
    args = parser.parse_args()
    for value in (args.maintainer, args.description, args.homepage):
        if value is not None and (not value.strip() or any(ord(char) < 32 for char in value) or "\\" in value):
            parser.error("출시 메타데이터는 비어 있지 않은 한 줄이어야 하며 제어 문자·역슬래시는 쓸 수 없어.")
    if args.release_version and not (args.maintainer and args.description):
        parser.error("--release-version에는 --maintainer와 --description이 필요해.")
    if args.maintainer and (not re.fullmatch(r"[^<>]+ <[^\s<>@]+@[^\s<>@]+>", args.maintainer)
                            or "example.invalid" in args.maintainer.lower()):
        parser.error("--maintainer에 실제 출시 담당자의 이름 <이메일>을 지정해 줘.")
    if args.homepage and not re.fullmatch(r"https://[^\s/]+(?:/[^\s]*)?", args.homepage):
        parser.error("--homepage는 HTTPS 주소여야 해.")
    arches = list(dict.fromkeys(args.arch or ["x64", "arm64"]))
    if args.skip_deb and args.skip_tar and not (args.rpm or args.appimage):
        common.fail("--skip-deb 와 --skip-tar 를 함께 주면 만들 것이 없어(--rpm 이나 --appimage 를 더해 줘).")
    require_tools(args.rpm, args.appimage)
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    electron = package.get("devDependencies", {}).get("electron")
    if not isinstance(electron, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", electron):
        common.fail("package.json의 Electron 버전은 범위가 아닌 정확한 버전으로 고정해야 해.")
    version = package.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        common.fail("앱 버전 형식을 확인해 줘.")
    if args.release_version is not None and args.release_version != version:
        parser.error("--release-version이 package.json 버전과 달라. 앱 버전부터 확정하고 빌드해 줘.")
    settings = common.update_settings()
    common.check_public_release()
    # Append +r<release> to the .deb version when a release number exists. Keep the plain app version in info.json.
    package_version = deb_version(version, settings.get("release"))
    source_hashes, built_hashes = common.inspect_build()
    release_metadata = {"version": version, "maintainer": args.maintainer or MAINTAINER,
                        "description": args.description, "homepage": args.homepage,
                        "releaseVersionExplicit": args.release_version is not None}
    artifacts = ROOT / "artifacts"
    cache = artifacts / "cache" / f"electron-v{electron}"
    cache.mkdir(parents=True, exist_ok=True)
    if cache.resolve() != cache.absolute():
        common.fail("캐시 폴더가 심볼릭 링크를 경유하므로 중단했어.")
    runtimes = {arch: runtime_archive(electron, cache, arch) for arch in arches}
    appimage_runtimes = {}
    if args.appimage:
        runtime_cache = artifacts / "cache" / f"type2-runtime-{APPIMAGE_RUNTIME_VERSION}"
        runtime_cache.mkdir(parents=True, exist_ok=True)
        if runtime_cache.resolve() != runtime_cache.absolute():
            common.fail("AppImage 런타임 캐시 폴더가 심볼릭 링크를 경유하므로 중단했어.")
        appimage_runtimes = {arch: appimage_runtime(runtime_cache, arch) for arch in arches}
    tag =datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:10]
    run_directory = artifacts / f"Lair-{version}-linux-{tag}"
    run_directory.mkdir(exist_ok=False)
    mtime = int(time.time())
    rows = []
    outputs = []
    for arch in arches:
        archive, runtime = runtimes[arch]
        stage_root, stage, app_hashes, notice_hashes, minimal = stage_app(arch, archive, run_directory, version, tag, settings, source_hashes, built_hashes, rows)
        top = f"{PACKAGE}-{version}-linux-{arch}"
        manifest = {"created_at_utc": datetime.now(timezone.utc).isoformat(), "application": minimal, "platform": f"linux-{arch}",
                    "runtime": runtime, "documentation_url": common.DOCUMENTATION, "licensing": common.licensing_manifest(notice_hashes),
                    "app_sha256": app_hashes, "cli_shell_sha256": {f"resources/bin/{CLI_COMMAND}": common.digest(stage / "resources" / "bin" / CLI_COMMAND)},
                    "source_sha256": source_hashes,
                    "build_freshness": "번들은 입력 수정 시각 비교, HTML/CSS는 바이트 해시 비교. 재현 빌드 검증은 아님.",
                    "scope": SCOPE, "distribution_metadata": release_metadata}
        common.write_new(stage / "package-manifest.json", common.json_text(manifest))
        items = entries(stage)
        files = [(relative, mode) for relative, _path, kind, mode in items if kind == "file"]
        platform = f"linux-{arch}"
        natives = [f"resources/app/{name}" for name in common.check_natives(stage / "resources/app", platform)[platform]]
        staged = {relative for relative, _ in files}
        for native in natives:
            if native not in staged:
                common.fail(f"압축할 파일에 필수 네이티브 부품이 없어: {native}")
        if common.input_hashes() != source_hashes or any(common.digest(ROOT / name) != expected for name, expected in built_hashes.items()):
            common.fail(f"포장 도중 소스나 빌드가 바뀌었어. 미완료 결과는 사용하지 마: {run_directory}")
        if not args.skip_tar:
            tar_path = run_directory / f"Lair-{version}-linux-{arch}.tar.gz"
            with tar_path.open("xb") as stream:
                tar, gz = new_tar(stream, mtime)
                tar.addfile(tar_info(f"{top}/", "dir", 0o755, 0, mtime))
                add_entries(tar, f"{top}/", items, mtime)
                add_bytes(tar, f"{top}/README-LINUX.txt", readme_text(version, electron, runtime, arch, top).encode("utf-8"), 0o644, mtime)
                tar.close()
                gz.close()
            with tarfile.open(tar_path, "r:gz") as check:
                names = check.getnames()
                if any(not name.startswith(f"{top}/") and name != top for name in names) or f"{top}/{PACKAGE}" not in names:
                    common.fail(f"tar.gz 최상위 폴더·실행 파일 확인 실패: {tar_path.name}")
                if not check.getmember(f"{top}/{PACKAGE}").mode & 0o111:
                    common.fail("tar.gz 의 실행 파일에 실행 비트가 없어.")
                for native in natives:
                    member = f"{top}/{native}"
                    info = check.getmember(member) if member in names else None
                    if info is None or not info.isreg() or not info.size:
                        common.fail(f"tar.gz에 필수 네이티브 부품이 없거나 비어 있어: {member}")
                if f"{top}/{INSTALL_KIND}" in names:
                    common.fail(f"tar.gz 에 {INSTALL_KIND} 가 있어(앱이 링크 모드가 돼): {tar_path.name}")
            rows.append((tar_path.name, "최상위 폴더·실행 비트 확인", ""))
            outputs.append((arch, "tar.gz", tar_path))
        if not args.skip_deb:
            deb_path = run_directory / f"{PACKAGE}_{package_version}_{ARCHES[arch]['deb']}.deb"
            desktop = desktop_entry(args.description).encode("utf-8")
            md5s = []
            installed = len(desktop)
            data_stream = io.BytesIO()
            tar, gz = new_tar(data_stream, mtime)
            for name in ("./", "./opt/", f"./opt/{PACKAGE}/"):
                tar.addfile(tar_info(name, "dir", 0o755, 0, mtime))
            for relative, path, kind, mode in items:
                name = f"./opt/{PACKAGE}/{relative}" + ("/" if kind == "dir" else "")
                info = tar_info(name, kind, mode, path.stat().st_size if kind == "file" else 0, mtime)
                if kind == "file":
                    digest = hashlib.md5()
                    with path.open("rb") as handle:
                        for chunk in iter(lambda: handle.read(common.CHUNK), b""):
                            digest.update(chunk)
                    md5s.append(f"{digest.hexdigest()}  opt/{PACKAGE}/{relative}\n")
                    installed += path.stat().st_size
                    with path.open("rb") as handle:
                        tar.addfile(info, handle)
                else:
                    tar.addfile(info)
            # This .deb-only marker limits updates to a download link.
            kind_data = b"deb\n"
            add_bytes(tar, f"./opt/{PACKAGE}/{INSTALL_KIND}", kind_data, 0o644, mtime)
            md5s.append(f"{hashlib.md5(kind_data).hexdigest()}  opt/{PACKAGE}/{INSTALL_KIND}\n")
            installed += len(kind_data)
            # Link /opt/lair-preview/lair-preview to the new binary for 0.4.x autostart entries.
            # Replaces installs this link where the old package's files were removed. postinst leaves the old path intact.
            tar.addfile(tar_info(f"./opt/{OLD_PACKAGE}/", "dir", 0o755, 0, mtime))
            tar.addfile(tar_info(f"./opt/{OLD_PACKAGE}/{OLD_PACKAGE}", "link", 0o777, 0, mtime, f"{INSTALL_DIR}/{PACKAGE}"))
            for name in ("./usr/", "./usr/bin/", "./usr/share/", "./usr/share/applications/"):
                tar.addfile(tar_info(name, "dir", 0o755, 0, mtime))
            # Reserve /usr/bin/lair for the CLI wrapper symlink to avoid a collision with the executable.
            tar.addfile(tar_info(f"./usr/bin/{CLI_COMMAND}", "link", 0o777, 0, mtime, CLI_SHELL_PATH))
            add_bytes(tar, f"./usr/share/applications/{DESKTOP_FILE}", desktop, 0o644, mtime)
            md5s.append(f"{hashlib.md5(desktop).hexdigest()}  usr/share/applications/{DESKTOP_FILE}\n")
            # Install hicolor PNGs at each size for desktop lookup via Icon=lair in the .desktop file.
            for name in ("./usr/share/icons/", "./usr/share/icons/hicolor/"):
                tar.addfile(tar_info(name, "dir", 0o755, 0, mtime))
            for size, icon_path in icon_files():
                for name in (f"./usr/share/icons/hicolor/{size}x{size}/", f"./usr/share/icons/hicolor/{size}x{size}/apps/"):
                    tar.addfile(tar_info(name, "dir", 0o755, 0, mtime))
                icon_data = icon_path.read_bytes()
                add_bytes(tar, f"./usr/share/icons/hicolor/{size}x{size}/apps/{PACKAGE}.png", icon_data, 0o644, mtime)
                md5s.append(f"{hashlib.md5(icon_data).hexdigest()}  usr/share/icons/hicolor/{size}x{size}/apps/{PACKAGE}.png\n")
                installed += len(icon_data)
            tar.close()
            gz.close()
            control_stream = io.BytesIO()
            tar, gz = new_tar(control_stream, mtime)
            tar.addfile(tar_info("./", "dir", 0o755, 0, mtime))
            add_bytes(tar, "./control", control_text(package_version, arch, -(-installed // 1024),
                      args.maintainer or MAINTAINER, args.description, args.homepage).encode("utf-8"), 0o644, mtime)
            add_bytes(tar, "./md5sums", "".join(md5s).encode("utf-8"), 0o644, mtime)
            add_bytes(tar, "./postinst", postinst_text().encode("utf-8"), 0o755, mtime)
            tar.close()
            gz.close()
            build_deb(deb_path, control_stream.getvalue(), data_stream.getvalue(), mtime)
            verify_deb(deb_path, arch, package_version, files, rows, natives)
            outputs.append((arch, "deb", deb_path))
        if args.rpm:
            rpm_file = run_directory / f"{PACKAGE}-{package_version}-1.{ARCHES[arch]['rpm']}.rpm"
            build_rpm(rpm_file, arch, run_directory, stage, items, package_version, args)
            verify_rpm(rpm_file, natives, rows)
            outputs.append((arch, "rpm", rpm_file))
        if args.appimage:
            # No version in the name: the in-app update keeps the file path.
            appimage_path = run_directory / f"Lair-linux-{arch}.AppImage"
            runtime_path, runtime_info = appimage_runtimes[arch]
            check_elf(runtime_path, arch, appimage_path.name, rows)
            build_appimage(appimage_path, arch, run_directory, stage, manifest, runtime_path, runtime_info, args.description)
            verify_appimage(appimage_path, elf_end(runtime_path), natives, rows)
            outputs.append((arch, "AppImage", appimage_path))
        shutil.rmtree(stage_root)
    if common.input_hashes() != source_hashes:
        common.fail(f"포장 도중 소스가 바뀌었어. 미완료 결과는 사용하지 마: {run_directory}")
    result = []
    for arch, kind, path in outputs:
        file_hash = common.digest(path)
        sidecar = path.with_name(path.name + ".sha256")
        common.write_new(sidecar, f"{file_hash}  {path.name}\n")
        info_path = path.with_name(path.name + ".info.json")
        extra = {"format": kind, "arch": arch, "scope": SCOPE, "executable": PACKAGE, "distributionMetadata": release_metadata,
                 "checks": [f"{label}: {outcome}" for label, outcome, _ in rows if label.startswith(f"{arch} ") or label == path.name]}
        if kind == "AppImage":
            extra["appimageRuntime"] = appimage_runtimes[arch][1]
        # make-update-feed.mjs reads linux-<arch> for .tar.gz and linux-<arch>-deb, -rpm or -appimage for the others.
        # The archive field holds the package name.
        platform = f"linux-{arch}" + PLATFORM_SUFFIXES[kind]
        info = common.zip_info_value(platform, tag, settings, path.name, file_hash, path.stat().st_size, version, extra)
        info = {("archive" if key == "zip" else key): value for key, value in info.items()}
        common.write_new(info_path, common.json_text(info))
        result.append({"arch": arch, "format": kind, "file": str(path), "bytes": path.stat().st_size, "sha256": file_hash, "sha256_file": str(sidecar), "info": str(info_path)})
    print_table(rows)
    print(common.json_text({"folder": str(run_directory), "outputs": result}), end="")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, tarfile.TarError) as error:
        print(f"Linux 개발판 포장을 중단했어: {error}", file=sys.stderr)
        sys.exit(1)
