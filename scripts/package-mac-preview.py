#!/usr/bin/env python3
"""Manually package a macOS build with a verified Electron runtime.

LAIR_MAC_ARCH picks the architecture: arm64 (default, Apple Silicon) or x64 (Intel). One build made with
LAIR_MAC_UNIVERSAL=1 serves both, so either package can be made on either Mac.
"""

import ctypes
import importlib.util
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parent.parent
# Share packaging helpers between ZIP and DMG builds.
sys.dont_write_bytecode = True
_dmg_spec = importlib.util.spec_from_file_location("mac_dmg", ROOT / "scripts" / "package-mac-dmg.py")
dmg = importlib.util.module_from_spec(_dmg_spec)
_dmg_spec.loader.exec_module(dmg)
common = dmg.common

DEFAULT_APP_NAME = "Lair"
DEFAULT_BUNDLE_ID = json.loads((ROOT / "src/shared/app-identity.json").read_text(encoding="utf-8"))["appId"]
# Test bundles can use a distinct name and identifier from the installed app.
APP_NAME = os.environ.get("LAIR_MAC_APP_NAME", "").strip() or DEFAULT_APP_NAME
# Menu bar and helper name. Rename the executable and app folder for public releases. Preserve test names set via the environment.
DISPLAY_NAME = "Lair" if APP_NAME == DEFAULT_APP_NAME else APP_NAME
BUNDLE_ID = os.environ.get("LAIR_MAC_BUNDLE_ID", "").strip() or DEFAULT_BUNDLE_ID
ARCH = os.environ.get("LAIR_MAC_ARCH", "").strip() or "arm64"
# Display name and the Mach-O name of each architecture.
ARCH_LABELS = {"arm64": ("Apple Silicon", "arm64"), "x64": ("Intel", "x86_64")}
SPEECH_NATIVE = f"dist/speech/native/darwin-{ARCH}/index.node"
SPEECH_LIST = "dist/speech/native.json"
SPEECH_FILES = (SPEECH_NATIVE, "dist/speech/LICENSE-whisper.node", "dist/speech/LICENSE-whisper.cpp",
                "dist/speech/LICENSE-silero-vad", "dist/speech/ggml-silero-v6.2.0.bin")
# Programs the desktop starts for computer use.
COMPUTER_HELPER = "dist/computer-use/helper"
COMPUTER_FILES = (COMPUTER_HELPER, "dist/computer-use/permission")
MIC_USAGE = {
    "en": "Lair uses the microphone to turn your speech into text. Audio isn't saved and is processed only on this computer or a computer you connected to.",
    "ko": "말한 내용을 글로 받아쓰는 데 마이크를 사용합니다. 녹음은 저장하지 않고 이 컴퓨터나 연결한 컴퓨터에서만 처리합니다.",
}
APPLE_OPEN_GUIDE = "https://support.apple.com/guide/mac-help/mh40616"
ELECTRON_PLATFORMS = "https://github.com/electron/electron/blob/v{version}/README.md#platform-support"
# Use Developer ID signing and notarization with a signing identity, or ad hoc signing without one.
SIGN_IDENTITY = os.environ.get("LAIR_MAC_SIGN_IDENTITY", "").strip()
SIGN_KEYCHAIN = os.environ.get("LAIR_MAC_SIGN_KEYCHAIN", "").strip()
NOTARY_PROFILE = os.environ.get("LAIR_MAC_NOTARY_PROFILE", "").strip()
NOTARY_KEYCHAIN = os.environ.get("LAIR_MAC_NOTARY_KEYCHAIN", "").strip()
ENTITLEMENTS = ROOT / "scripts" / "mac-entitlements.plist"
HELPER_ENTITLEMENTS = ROOT / "scripts" / "mac-entitlements-helper.plist"
COMPUTER_ENTITLEMENTS = ROOT / "scripts" / "mac-entitlements-computer.plist"
MACHO_MAGIC = {bytes.fromhex(value) for value in ("feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca")}


def run(*args):
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        common.fail(f"{Path(args[0]).name} 실패: {(result.stderr or result.stdout).strip()}")
    return result.stdout + result.stderr


def runtime_archive(version, cache):
    name = f"electron-v{version}-darwin-{ARCH}.zip"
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
        common.fail(f"공식 체크섬에서 macOS {ARCH} 파일을 하나로 확인할 수 없어: {sums}")
    common.cached_download(archive_url, archive)
    actual = common.digest(archive)
    if actual != matches[0]:
        common.fail(f"공식 SHA-256과 런타임 파일이 달라 사용을 중단했어: {archive}\n캐시를 자동으로 덮어쓰지 않았어.")
    return archive, {"version": version, "platform": "darwin", "arch": ARCH,
                     "archive_url": archive_url, "checksums_url": sums_url,
                     "sha256": actual, "bytes": archive.stat().st_size,
                     "checksums_sha256": common.digest(sums)}


def keychain_unlocked(path):
    """Check whether the signing keychain is unlocked without prompting the user."""
    security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    ref = ctypes.c_void_p()
    if security.SecKeychainOpen(str(path).encode(), ctypes.byref(ref)) != 0:
        return False
    status = ctypes.c_uint32()
    return security.SecKeychainGetStatus(ref, ctypes.byref(status)) == 0 and bool(status.value & 1)


def is_macho(path):
    if path.is_symlink() or not path.is_file():
        return False
    with path.open("rb") as handle:
        return handle.read(4) in MACHO_MAGIC


def bundle_executable(bundle):
    """Find the main executable signed with an app or framework bundle."""
    if bundle.suffix == ".framework":
        return ((bundle / "Versions" / "Current").resolve() / bundle.stem).resolve()
    info = plistlib.loads((bundle / "Contents" / "Info.plist").read_bytes())
    return (bundle / "Contents" / "MacOS" / info["CFBundleExecutable"]).resolve()


def sign_app(app_path, speech_binaries):
    """Sign and verify the package. Use ad hoc signing without an identity or sign inside out with Developer ID, hardened runtime and timestamps."""
    vision = app_path / "Contents" / "Resources" / "app" / common.VISION_NATIVE
    if not is_macho(vision):
        common.fail(f"Vision 부품이 Mach-O 파일이 아니야: {vision}")
    computer = [app_path / "Contents" / "Resources" / "app" / name for name in COMPUTER_FILES]
    for item in computer:
        if not is_macho(item):
            common.fail(f"컴퓨터 조작 부품이 Mach-O 파일이 아니야: {item}")
    if not SIGN_IDENTITY:
        # Sign modules under Resources explicitly too. Developer ID builds include them in loose below.
        run("/usr/bin/codesign", "--force", "--sign", "-", str(vision), *map(str, computer), *map(str, speech_binaries))
        run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", str(app_path))
        run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app_path))
        signature = run("/usr/bin/codesign", "-dv", str(app_path))
        return {"kind": "adhoc", "team": None, "notarized": False,
                "summary": "adhoc" if "Signature=adhoc" in signature else signature.strip()[-200:]}
    if not SIGN_KEYCHAIN:
        common.fail("Developer ID 서명에는 서명 키체인 경로(LAIR_MAC_SIGN_KEYCHAIN)도 줘.")
    if not keychain_unlocked(SIGN_KEYCHAIN):
        common.fail("서명 키체인이 잠겨 있어. 운영체제 창을 띄우지 않으려고 멈췄어. security unlock-keychain 으로 먼저 열어 줘.")
    base = ["/usr/bin/codesign", "--force", "--timestamp", "--options", "runtime", "--sign", SIGN_IDENTITY, "--keychain", SIGN_KEYCHAIN]
    bundles = []
    files = []
    for folder, _dirs, names in os.walk(app_path):
        path = Path(folder)
        if path != app_path and path.suffix in (".app", ".framework") and not path.is_symlink():
            bundles.append(path)
        files.extend(path / name for name in names)
    mains = {bundle_executable(item) for item in [*bundles, app_path]}
    loose = [item for item in files if item.resolve() not in mains and is_macho(item)]
    for item in sorted(loose, key=lambda value: len(value.parts), reverse=True):
        run(*base, *(["--entitlements", str(COMPUTER_ENTITLEMENTS)] if item == computer[0] else []), str(item))
    for item in sorted(bundles, key=lambda value: len(value.parts), reverse=True):
        run(*base, *(["--entitlements", str(HELPER_ENTITLEMENTS)] if item.suffix == ".app" else []), str(item))
    run(*base, "--entitlements", str(ENTITLEMENTS), str(app_path))
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", "--verbose=2", str(app_path))
    details = run("/usr/bin/codesign", "-dv", "--verbose=4", str(app_path))
    team = re.search(r"^TeamIdentifier=(\w+)$", details, re.M)
    if "Authority=Developer ID Application" not in details or "(runtime)" not in details or not team or team.group(1) == "not":
        common.fail("Developer ID 서명 확인이 기대와 달라(서명 기관·팀·강화된 실행 환경).")
    return {"kind": "developer-id", "team": team.group(1), "notarized": False, "summary": f"developer-id {team.group(1)} runtime",
            "signed_files": len(loose), "signed_bundles": len(bundles) + 1}


def notarize(app_path, work_directory):
    """Obtain Apple notarization and staple the ticket to the app. Require a Notarized Developer ID assessment."""
    submission = work_directory / "notarize-submit.zip"
    try:
        run("/usr/bin/ditto", "-c", "-k", "--keepParent", str(app_path), str(submission))
        notary_id = dmg.notary_submit(submission, NOTARY_PROFILE, NOTARY_KEYCHAIN)
    finally:
        submission.unlink(missing_ok=True)
    run("/usr/bin/xcrun", "stapler", "staple", str(app_path))
    run("/usr/bin/xcrun", "stapler", "validate", str(app_path))
    assessment = subprocess.run(["/usr/sbin/spctl", "--assess", "--type", "execute", "-vv", str(app_path)], capture_output=True, text=True)
    if assessment.returncode != 0 or "Notarized Developer ID" not in assessment.stderr + assessment.stdout:
        common.fail(f"공증 뒤 운영체제 평가가 기대와 달라: {(assessment.stderr or assessment.stdout).strip()[-300:]}")
    return notary_id


def signing_text(signing):
    if signing["kind"] == "adhoc":
        return "로컬 서명(ad-hoc), 공증 없음"
    return f"Developer ID 서명(팀 {signing['team']}), {'애플 공증을 받음' if signing['notarized'] else '공증 없음'}"


def readme(version, electron, runtime, signing, settings):
    platforms = ELECTRON_PLATFORMS.format(version=electron)
    engines = ", ".join(common.engine_labels())
    label, cpu = ARCH_LABELS[ARCH]
    other = ARCH_LABELS["x64" if ARCH == "arm64" else "arm64"][0]
    signing_en = ("signed locally (ad-hoc), not notarized" if signing["kind"] == "adhoc"
                  else f"Developer ID signed (team {signing.get('team')}), {'notarized by Apple' if signing.get('notarized') else 'not notarized'}")
    return (
        f"Lair macOS {label}\n\n"
        "지원 범위\n"
        f"- macOS 13(Ventura) 이상, {label}({cpu}). {other} Mac은 {other}용 꾸러미를 받으세요.\n"
        f"- 지원 운영체제 범위(앱 실행 환경 {electron} 기준): {platforms}\n"
        f"- 엔진: 아래 중 하나 이상을 이 Mac에 설치하고 로그인해 두세요: {engines}. 지원하는 엔진 판은 앱의 첫 화면과 설정의 엔진 칸이 확인해 알려 줍니다. 앱은 엔진 로그인 정보를 담지 않습니다.\n\n"
        "무결성 확인\n"
        "- 내려받은 주소 끝에 .sha256 을 붙인 주소에 같은 이름의 확인 파일이 있습니다.\n"
        "- 두 파일을 같은 폴더에 두고: shasum -a 256 -c <ZIP 이름>.sha256 (OK 가 나오면 같습니다)\n"
        "- 또는 shasum -a 256 <ZIP 이름> 으로 나온 값이 .sha256 파일의 값과 같은지 비교하세요. 다르면 열지 마세요.\n"
        "- 꾸러미 안 package-manifest.json에 앱 파일별 해시와 공식 런타임의 출처·해시가 있습니다.\n\n"
        "설치\n"
        f"1. ZIP을 풀어 \"{APP_NAME}.app\"을 응용 프로그램 폴더로 옮기세요.\n"
        + (("2. 애플 공증을 받은 판입니다. 처음 열 때 인터넷에서 받은 앱이라고 한 번 물으면 열기를 누르세요.\n\n") if signing["notarized"] else (
        "2. 서명·공증 전 판이라 처음 열 때 macOS가 막을 수 있습니다. 그러면 Apple 안내대로 시스템 설정 > 개인정보 보호 및 보안에서\n"
        f"   \"그래도 열기\"를 누르세요(차단 뒤 약 1시간 안, 로그인 암호 필요): {APPLE_OPEN_GUIDE}\n"
        "   배포 출처를 확인한 경우에만 허용하세요. 앱은 이 과정을 대신 우회하지 않습니다.\n\n")) +
        "기록과 제거\n"
        "- 기록은 ~/Library/Application Support/Lair 에 저장합니다. 앱과 따로 있어서 앱을 지워도 남습니다. 이전 판을 쓰던 분은 기록이 ~/Library/Application Support/Lair Next Development 에 그대로 있고 앱도 그 폴더를 계속 씁니다.\n"
        "- 기록 형식이 바뀌는 갱신 때는 그 옆 \"<기록 폴더 이름> 갱신 전 백업\" 폴더(예: \"Lair 갱신 전 백업\")에 백업을 먼저 만듭니다.\n"
        "- 기록까지 지우려면 앱을 지운 뒤 두 폴더를 직접 지우세요.\n\n"
        "터미널 명령\n"
        f"- \"{APP_NAME}.app/Contents/Resources/bin/lair\" 가 lair 명령입니다. 앱 설정의 명령줄 절에서 ~/.local/bin/lair 링크를 만들 수 있습니다.\n"
        "- lair:// 링크는 이 앱 꾸러미가 처리기로 등록됩니다. 같은 식별자를 쓰는 다른 앱이 있으면 설정에서 처리기를 확인하세요.\n\n"
        "갱신\n"
        "1. 진행 중인 요청이 끝난 뒤 앱을 끄세요(Lair 종료). 켜져 있는 앱의 파일을 바꾸지 마세요.\n"
        "2. 새 ZIP의 해시를 확인하고 응용 프로그램 폴더의 앱을 새 앱으로 바꾸세요.\n"
        "3. 새 앱을 켜세요. 옛 버전은 더 새로운 형식의 기록을 열지 않으니, 되돌릴 때는 갱신 전 백업을 옛 버전의 데이터 폴더로 쓰세요.\n"
        + ("설정 > 정보 > 버전과 갱신에서 새 판을 확인·받기·다시 시작해 갱신할 수 있습니다. 새 판이 뜨지 못하면 이전 판으로 돌아옵니다.\n" if "updateFeed" in settings else "")
        + "\n"
        f"이 꾸러미: Lair {version}, {signing_text(signing)}.\n"
        f"공식 런타임: {runtime['archive_url']}\n공식 체크섬: {runtime['checksums_url']}\n"
        f"공식 포장 문서: {common.DOCUMENTATION}\n"
        "\n----------------------------------------------------------------\n\n"
        f"Lair macOS {label}\n\n"
        "Supported\n"
        f"- macOS 13 (Ventura) or later, {label} ({cpu}). For an {other} Mac, get the {other} package.\n"
        f"- Supported OS range (app runtime {electron}): {platforms}\n"
        f"- Engines: install and sign in to at least one of these on this Mac: {engines}. The first-run screen and the engine section in Settings check the supported engine versions. The app does not include engine sign-in data.\n\n"
        "Verify the download\n"
        "- The checksum file has the same address as the download with .sha256 added.\n"
        "- With both files in the same folder: shasum -a 256 -c <ZIP name>.sha256 (OK means they match)\n"
        "- Or compare the value printed by shasum -a 256 <ZIP name> with the one in the .sha256 file. If it differs, do not open it.\n"
        "- package-manifest.json in the package lists the hash of every app file and the source and hash of the official runtime.\n\n"
        "Install\n"
        f"1. Extract the ZIP and move \"{APP_NAME}.app\" to the Applications folder.\n"
        + (("2. This version is notarized by Apple. When you first open it, macOS asks once about an app downloaded from the internet; choose Open.\n\n") if signing["notarized"] else (
        "2. This version is not signed and notarized, so macOS may block it the first time you open it. Then, as Apple describes, go to System Settings > Privacy & Security\n"
        f"   and click \"Open Anyway\" (within about an hour after the block, login password required): {APPLE_OPEN_GUIDE}\n"
        "   Allow it only if you have confirmed where it came from. The app does not bypass this step for you.\n\n")) +
        "Records and removal\n"
        "- Records are saved in ~/Library/Application Support/Lair. They are kept apart from the app and remain after the app is removed. If you used an earlier version, your records stay in ~/Library/Application Support/Lair Next Development and the app keeps using that folder.\n"
        "- When an update changes the record format, a backup is made first in the \"<record folder name> 갱신 전 백업\" folder next to it (for example \"Lair 갱신 전 백업\").\n"
        "- To delete the records too, remove the app and then delete both folders yourself.\n\n"
        "Terminal command\n"
        f"- \"{APP_NAME}.app/Contents/Resources/bin/lair\" is the lair command. The command line section of the app settings can create the ~/.local/bin/lair link.\n"
        "- This app bundle is registered as the lair:// link handler. If another app uses the same identifier, check the handler in the settings.\n\n"
        "Updates\n"
        "1. After running requests finish, quit the app (Quit Lair). Do not change the files of a running app.\n"
        "2. Verify the new ZIP's hash and replace the app in the Applications folder with the new one.\n"
        "3. Open the new app. Older versions do not open records in a newer format, so to go back, use the pre-update backup as the old version's data folder.\n"
        + ("You can check for, download, and apply new versions by restarting in Settings > About > Version and updates. If the new version cannot start, the app returns to the previous version.\n" if "updateFeed" in settings else "")
        + "\n"
        f"This package: Lair {version}, {signing_en}.\n"
        f"Official runtime: {runtime['archive_url']}\nOfficial checksums: {runtime['checksums_url']}\n"
        f"Official packaging docs: {common.DOCUMENTATION}\n"
    )


def check_names():
    """Validate name characters. Require LAIR_STORAGE_NAME for custom names or IDs to avoid sharing the installed app's secure storage entry."""
    if not re.fullmatch(r"[A-Za-z0-9 _-]{1,40}", APP_NAME):
        common.fail("LAIR_MAC_APP_NAME은 영문·숫자·공백·-·_ 1~40자여야 해.")
    if not re.fullmatch(r"[A-Za-z0-9.-]{1,100}", BUNDLE_ID):
        common.fail("LAIR_MAC_BUNDLE_ID는 영문·숫자·.·- 1~100자여야 해.")
    storage = os.environ.get("LAIR_STORAGE_NAME", "").strip()
    if APP_NAME != DEFAULT_APP_NAME or BUNDLE_ID != DEFAULT_BUNDLE_ID:
        if not storage:
            common.fail("앱 이름·식별자가 기본값과 달라. 설치판 보안 저장소를 쓰지 않게 LAIR_STORAGE_NAME 도 줘.")
        if storage.lower() in ("lair", "lair development"):
            common.fail("시험 꾸러미의 LAIR_STORAGE_NAME 은 운영판('Lair')·개발판('Lair Development') 보안 저장소 이름과 달라야 해.")
    elif storage:
        common.fail("기본 이름·식별자 판(운영판)은 보안 저장소 이름이 'Lair' 로 고정이야. LAIR_STORAGE_NAME 을 빼 줘.")


def main():
    if sys.platform != "darwin":
        common.fail("macOS 개발판은 macOS에서 포장해 줘(ditto·codesign 사용).")
    if ARCH not in ARCH_LABELS:
        common.fail(f"LAIR_MAC_ARCH 는 arm64 또는 x64 여야 해: {ARCH}")
    settings = common.update_settings()
    if NOTARY_PROFILE and not SIGN_IDENTITY:
        common.fail("LAIR_MAC_NOTARY_PROFILE 을 줬는데 Developer ID 서명(LAIR_MAC_SIGN_IDENTITY)이 없어. 공증은 Developer ID 서명이 있어야 받을 수 있어서, 공증이 빠진 꾸러미가 나오지 않게 시작할 때 멈췄어.")
    check_names()
    common.check_public_release()
    source_hashes, built_hashes = common.inspect_build()
    # Each bundle carries the on-device speech module of its own architecture.
    # Compare the build against the vendored copy to catch stale modules.
    # Include the voice activity detection model and three MIT notices.
    for built, vendor in zip(SPEECH_FILES, (f"vendor/whisper/darwin-{ARCH}/index.node", "vendor/whisper/LICENSE-whisper.node", "vendor/whisper/LICENSE-whisper.cpp",
                                          "vendor/whisper/LICENSE-silero-vad", "vendor/whisper/ggml-silero-v6.2.0.bin")):
        if common.digest(ROOT / built) != common.digest(ROOT / vendor):
            common.fail(f"{built}가 vendor 사본과 달라. 저장소에서 npm run build 후 다시 실행해 줘.")
        built_hashes[built] = common.digest(ROOT / built)
    newest_input = max(path.stat().st_mtime_ns for path in common.input_paths())
    for name in COMPUTER_FILES:
        common.regular(ROOT / name)
        if (ROOT / name).stat().st_mtime_ns < newest_input:
            common.fail(f"{name}가 소스나 빌드 설정보다 오래됐어. 저장소에서 npm run build 후 다시 실행해 줘.")
        built_hashes[name] = common.digest(ROOT / name)
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    electron = package.get("devDependencies", {}).get("electron")
    if not isinstance(electron, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", electron):
        common.fail("package.json의 Electron 버전은 범위가 아닌 정확한 버전으로 고정해야 해.")
    version = package.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        common.fail("앱 버전 형식을 확인해 줘.")
    # Keep the display version in CFBundleShortVersionString. Use release (0..65535) for CFBundleVersion when available, else the display version.
    release = settings.get("release")
    common.os_version_numbers(version, release)
    bundle_version = str(release) if release is not None else version
    artifacts = ROOT / "artifacts"
    cache = artifacts / "cache" / f"electron-v{electron}"
    cache.mkdir(parents=True, exist_ok=True)
    if cache.resolve() != cache.absolute():
        common.fail("캐시 폴더가 심볼릭 링크를 경유하므로 중단했어.")
    archive, runtime = runtime_archive(electron, cache)
    tag = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:10]
    name = f"Lair-{version}-darwin-{ARCH}-{tag}"
    run_directory = artifacts / name
    run_directory.mkdir(exist_ok=False)
    bundle = run_directory / name
    bundle.mkdir(exist_ok=False)
    # ditto preserves framework symlinks and executable permissions during extraction.
    staging = run_directory / "runtime"
    run("/usr/bin/ditto", "-x", "-k", str(archive), str(staging))
    app_path = bundle / f"{APP_NAME}.app"
    (staging / "Electron.app").rename(app_path)
    for extra in sorted(staging.iterdir()):
        # Keep the runtime's original LICENSE, third-party notices and version file in the package.
        common.regular(extra)
        extra.rename(bundle / extra.name)
    staging.rmdir()
    app = app_path / "Contents" / "Resources" / "app"
    # DMG installations and in-app updates retain only the .app, so copy Electron notices into Resources before signing.
    for notice in common.ELECTRON_NOTICES:
        source = bundle / notice
        common.regular(source)
        target = app.parent / notice
        with source.open("rb") as incoming, target.open("xb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, common.CHUNK)
        if not target.stat().st_size or common.digest(target) != common.digest(source):
            common.fail(f"Electron 고지가 비었거나 원본과 달라: {notice}")
    app.mkdir(exist_ok=False)
    app_hashes = {}
    for relative_path in (*common.DIST, *common.terminal_files(), *common.web_files(), *common.documents_files(f"darwin-{runtime['arch']}"), *SPEECH_FILES, *COMPUTER_FILES):
        source = ROOT / relative_path
        target = app / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as incoming, target.open("xb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, common.CHUNK)
        # The document worker and the desktop launch these executables as child processes.
        if relative_path in (common.VISION_NATIVE, *COMPUTER_FILES):
            target.chmod(0o755)
        actual = common.digest(target)
        if actual != built_hashes[relative_path]:
            common.fail("포장 도중 빌드 파일이 바뀌었어. 이 결과는 사용하지 말고 다시 포장해 줘.")
        app_hashes[relative_path] = actual
    # The runtime module list names only this bundle's speech module, whichever architecture built dist.
    common.write_new(app / SPEECH_LIST, json.dumps([{"file": f"native/darwin-{ARCH}/index.node", "fastWindow": True, "vulkan": False}], separators=(",", ":")))
    app_hashes[SPEECH_LIST] = common.digest(app / SPEECH_LIST)
    # The terminal pane's node-pty helper needs execute permission to launch a shell.
    for relative_path, source in common.pty_natives(f"darwin-{ARCH}"):
        target = app / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        if target.name == "spawn-helper":
            target.chmod(0o755)
        app_hashes[relative_path] = common.digest(target)
        if app_hashes[relative_path] != common.digest(source):
            common.fail(f"터미널 부품을 복사하는 도중 내용이 바뀌었어: {relative_path}")
    # Remote input module (robotjs).
    relative_path, source = common.screen_native(f"darwin-{ARCH}")
    target = app / relative_path
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)
    app_hashes[relative_path] = common.digest(target)
    if app_hashes[relative_path] != common.digest(source):
        common.fail(f"원격 화면 부품을 복사하는 도중 내용이 바뀌었어: {relative_path}")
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
    speech_notices, speech_sizes = common.install_transcribe(app, f"darwin-{ARCH}", app_hashes, built_hashes)
    notices = [entry for entry in common.THIRD_PARTY_NOTICE_ENTRIES if not common.is_tesseract_file(entry[0])]
    notices.extend(speech_notices)
    notice_paths = common.third_party_notice_paths(notices)
    notice_hashes = {path: app_hashes[path] for path in notice_paths if path in app_hashes}
    missing_notices = [path for path in notice_paths if path not in notice_hashes]
    if missing_notices:
        common.fail("꾸러미에 실을 제삼자 고지가 빠졌어:\n" + "\n".join(f"- {path}" for path in missing_notices))
    app_hashes["THIRD-PARTY-NOTICES.txt"] = common.write_third_party_notices_index(app, notices)
    # The app displays this embedded build number even if the installation folder is renamed.
    common.write_new(app / "build.json", common.json_text(common.build_info_value(tag, settings)))
    app_hashes["build.json"] = common.digest(app / "build.json")
    # The CLI wrapper (Contents/Resources/bin/lair) sits outside Resources/app and its manifest. Add it before signing
    # so the signature seals it as a bundle resource. This helper also checks for the bundled dist/cli/lair.cjs.
    cli_shell_hashes = {"Contents/Resources/bin/lair": common.digest(common.install_cli_shell(app_path / "Contents" / "Resources", "lair", app_hashes))}
    # Follow Electron packaging conventions for the executable, helper apps and binaries, and Info.plist names and IDs.
    # An executable named Electron makes app.isPackaged report a development build.
    contents = app_path / "Contents"
    (contents / "MacOS" / "Electron").rename(contents / "MacOS" / APP_NAME)
    info_path = contents / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    info.update({"CFBundleExecutable": APP_NAME, "CFBundleName": DISPLAY_NAME, "CFBundleDisplayName": DISPLAY_NAME,
                 "CFBundleIdentifier": BUNDLE_ID, "CFBundleShortVersionString": version, "CFBundleVersion": bundle_version,
                 # Default English prompt for first microphone use during dictation. Localize it in InfoPlist.strings below.
                 "NSCameraUsageDescription": "Lair uses the camera to scan a connection QR code.",
                 "NSMicrophoneUsageDescription": MIC_USAGE["en"],
                 # macOS uses this declaration alone to register the app for lair:// links, with no runtime registration call.
                 "CFBundleURLTypes": [{"CFBundleURLName": f"{BUNDLE_ID}.lair-link", "CFBundleURLSchemes": ["lair"]}]})
    # Electron's AtomApplication receives open-url events. Add it if missing from the runtime and reject any other value.
    if info.setdefault("NSPrincipalClass", "AtomApplication") != "AtomApplication":
        common.fail(f"Info.plist 의 NSPrincipalClass 가 AtomApplication 이 아니야: {info['NSPrincipalClass']}")
    # Replace the default Electron icon with the app icon (assets/icon/SOURCE.md) before signing.
    info.setdefault("CFBundleIconFile", "electron.icns")
    if info["CFBundleIconFile"] != "electron.icns":
        common.fail(f"Info.plist 의 CFBundleIconFile 이 electron.icns 가 아니야: {info['CFBundleIconFile']}")
    icns_source = ROOT / "assets" / "icon" / "generated" / "app.icns"
    if not icns_source.is_file():
        common.fail("assets/icon/generated/app.icns 가 없어. python3 scripts/make-icons.py 를 돌려.")
    shutil.copyfile(icns_source, contents / "Resources" / "electron.icns")
    info_path.write_bytes(plistlib.dumps(info))
    # Write localized microphone permission prompts before signing so the signature seals them as bundle resources.
    for language, text in MIC_USAGE.items():
        strings_path = contents / "Resources" / f"{language}.lproj" / "InfoPlist.strings"
        strings_path.parent.mkdir(parents=True, exist_ok=True)
        strings_path.write_text(f'"NSMicrophoneUsageDescription" = "{text}";\n', encoding="utf-8")
    frameworks = contents / "Frameworks"
    helpers = sorted(frameworks.glob("Electron Helper*.app"))
    if not helpers:
        common.fail("런타임에서 Electron 도우미 앱을 찾지 못했어.")
    for helper in helpers:
        suffix = helper.name[len("Electron Helper"):-len(".app")]
        # Electron uses the main CFBundleName to locate '<name> Helper(role).app/Contents/MacOS/<name> Helper(role)', so helper names must match.
        renamed = f"{DISPLAY_NAME} Helper{suffix}"
        (helper / "Contents" / "MacOS" / f"Electron Helper{suffix}").rename(helper / "Contents" / "MacOS" / renamed)
        helper_info_path = helper / "Contents" / "Info.plist"
        helper_info = plistlib.loads(helper_info_path.read_bytes())
        helper_info.update({"CFBundleExecutable": renamed, "CFBundleName": renamed, "CFBundleDisplayName": renamed,
                            "CFBundleIdentifier": str(helper_info.get("CFBundleIdentifier", "")).replace("com.github.Electron", BUNDLE_ID)})
        helper_info_path.write_bytes(plistlib.dumps(helper_info))
        helper.rename(frameworks / f"{renamed}.app")
    # Sign and verify the modified bundle (ad hoc or Developer ID). With a notarization profile, notarize and staple the ticket.
    cpu = ARCH_LABELS[ARCH][1]
    speech_binaries = [app / name for name in app_hashes if name.startswith(common.SPEECH_MODULES + "/")
                       and name.lower().endswith((".node", ".dylib"))]
    for binary in speech_binaries:
        if not is_macho(binary) or run("/usr/bin/lipo", "-archs", str(binary)).split() != [cpu]:
            common.fail(f"{ARCH} 전용 음성 부품이 아니야: {binary}")
    for binary in (app_path / "Contents" / "MacOS" / APP_NAME, app / SPEECH_NATIVE, app / f"dist/screen/native/darwin-{ARCH}/robotjs.node",
                   app / f"{common.PTY_DIST}/prebuilds/darwin-{ARCH}/pty.node", *(app / name for name in COMPUTER_FILES)):
        if cpu not in run("/usr/bin/lipo", "-archs", str(binary)).split():
            common.fail(f"{ARCH} 앱에 맞지 않는 실행 파일이야: {binary}")
    signing = sign_app(app_path, speech_binaries)
    for binary in speech_binaries:
        run("/usr/bin/codesign", "--verify", "--strict", "--all-architectures", str(binary))
    run("/usr/bin/codesign", "--verify", "--strict", "--all-architectures", str(app / common.VISION_NATIVE))
    if signing["kind"] == "developer-id" and NOTARY_PROFILE:
        signing["notary_id"] = notarize(app_path, run_directory)
        signing["notarized"] = True
    # Signing changes Mach-O bytes. Recompute the final app hashes for update verification after signing and notarization.
    signed_changed = []
    for relative_path, before in list(app_hashes.items()):
        after = common.digest(app / relative_path)
        if after != before:
            signed_changed.append(relative_path)
            app_hashes[relative_path] = after
    # Match the app's files against the manifest because the updater rejects unlisted files, links and special files.
    actual_files = set()
    # Iterate with entry to avoid overwriting the bundle name and naming the ZIP and manifest after the last file.
    for current, folders, names in os.walk(app):
        for entry in folders + names:
            path = Path(current) / entry
            if path.is_symlink() or not (path.is_dir() or path.is_file()):
                common.fail(f"앱 폴더에 링크나 특수 파일이 있어: {path.relative_to(app).as_posix()}")
            if path.is_file():
                actual_files.add(path.relative_to(app).as_posix())
    if actual_files != set(app_hashes):
        common.fail("앱 폴더 파일이 확인표와 달라: " + ", ".join(sorted(actual_files ^ set(app_hashes))[:5]))
    # Check all file, directory and link names for printable ASCII (0x20..0x7E) as required by the updater.
    for current, folders, names in os.walk(bundle):
        for entry in folders + names:
            if any(ord(char) < 0x20 or ord(char) > 0x7E for char in entry):
                common.fail(f"꾸러미에 ASCII 가 아닌 이름이 있어: {(Path(current) / entry).relative_to(bundle).as_posix()!r}")
            # Apply the updater's link target rules too (0x20..0x7E, no backslashes).
            path = Path(current) / entry
            if path.is_symlink() and any(ord(char) < 0x20 or ord(char) > 0x7E or char == "\\" for char in os.readlink(path)):
                common.fail(f"꾸러미에 ASCII 가 아닌 링크 대상이 있어: {path.relative_to(bundle).as_posix()!r}")
    common.write_new(bundle / "README.txt", readme(version, electron, runtime, signing, settings))
    manifest = {"created_at_utc": datetime.now(timezone.utc).isoformat(),
                "application": minimal, "bundle": {"name": f"{APP_NAME}.app", "identifier": BUNDLE_ID,
                                                   "signature": signing["summary"], "signing": signing},
                "runtime": runtime, "documentation_url": common.DOCUMENTATION,
                "licensing": common.licensing_manifest(notice_hashes),
                "transcribe_packages": speech_sizes,
                "app_sha256": app_hashes, "cli_shell_sha256": cli_shell_hashes, "signed_changed": signed_changed, "readme_sha256": common.digest(bundle / "README.txt"),
                "source_sha256": source_hashes,
                "build_freshness": "번들은 입력 수정 시각 비교, HTML/CSS는 바이트 해시 비교. 재현 빌드 검증은 아님.",
                "scope": f"macOS {ARCH_LABELS[ARCH][0]} 개발판 수동 포장. {signing_text(signing)}, 설치 프로그램 없음. "
                         + ("앱 안 갱신 확인·받기·교체 있음." if "updateFeed" in settings else "갱신 확인 없음.")}
    manifest_path = bundle / "package-manifest.json"
    common.write_new(manifest_path, common.json_text(manifest))
    if common.input_hashes() != source_hashes or any(common.digest(ROOT / item) != expected for item, expected in built_hashes.items()):
        common.fail(f"포장 도중 소스나 빌드가 바뀌었어. 미완료 결과는 사용하지 마: {run_directory}")
    zip_path = run_directory / f"{name}.zip"
    run("/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", str(bundle), str(zip_path))
    common.verify_natives_zip(zip_path, app, f"darwin-{runtime['arch']}", app_hashes)
    zip_hash = common.digest(zip_path)
    sidecar = run_directory / f"{name}.zip.sha256"
    common.write_new(sidecar, f"{zip_hash}  {zip_path.name}\n")
    info_path = run_directory / f"{name}.zip.info.json"
    common.write_new(info_path, common.json_text(common.zip_info_value(
        f"darwin-{ARCH}", tag, settings, zip_path.name, zip_hash, zip_path.stat().st_size, version,
        {"bundleId": BUNDLE_ID, "executable": APP_NAME, "appName": f"{APP_NAME}.app"})))
    summary = {"folder": str(bundle), "app": str(app_path), "zip": str(zip_path), "bytes": zip_path.stat().st_size,
               "sha256": zip_hash, "sha256_file": str(sidecar), "manifest": str(manifest_path), "info": str(info_path),
               "signature": manifest["bundle"]["signature"]}
    # Add a first-install DMG only for public builds (LAIR_PUBLIC=1). Automatic updates use the ZIP above.
    if os.environ.get("LAIR_PUBLIC", "").strip() == "1":
        built = dmg.build_dmg(app_path, run_directory / f"{APP_NAME}-{version}-darwin-{ARCH}.dmg",
                              SIGN_IDENTITY, SIGN_KEYCHAIN, NOTARY_PROFILE, NOTARY_KEYCHAIN)
        summary.update({"dmg": built["dmg"], "dmg_bytes": built["bytes"], "dmg_sha256": built["sha256"],
                        "dmg_sha256_file": built["sha256_file"], "dmg_tag": tag})
    print(common.json_text(summary), end="")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        print(f"macOS 개발판 포장을 중단했어: {error}", file=sys.stderr)
        sys.exit(1)
