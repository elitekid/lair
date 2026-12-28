#!/usr/bin/env python3
"""Package a macOS app (Lair.app, arm64 or x64) in an installer DMG with an Applications link. Leave the update ZIP untouched.

package-mac-preview.py calls build_dmg and notary_submit. This script also runs as a standalone CLI.
- With a signing identity, verify the app's Developer ID signature and sign the DMG. With a notary profile, verify that the app is notarized and stapled,
  then notarize and staple the DMG. Notarization requires signing. With neither setting, create an unsigned DMG for testing.
- Only Lair.app and the /Applications link are visible. Add the app to assets/dmg/template.dmg, created by make-dmg-layout.py with the installer window layout and logo background. Write the final DMG's SHA-256 to the adjacent .sha256 file after signing and stapling.
- Read signing and notarization settings from LAIR_MAC_SIGN_IDENTITY, LAIR_MAC_SIGN_KEYCHAIN, LAIR_MAC_NOTARY_PROFILE and LAIR_MAC_NOTARY_KEYCHAIN.
"""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
# Check the same macOS modules for standalone DMGs and ZIPs.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("windows_preview", ROOT / "scripts" / "package-windows-preview.py")
common = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(common)
APP_ID = json.loads((ROOT / "src/shared/app-identity.json").read_text(encoding="utf-8"))["appId"]


def run(*command):
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        tail = (result.stderr or result.stdout).strip()[-400:]
        raise RuntimeError(f"{Path(command[0]).name} 실패(종료 {result.returncode}): {tail}")
    return result.stdout + result.stderr


def notary_submit(path, profile, keychain=""):
    """Submit via notarytool and wait. Return the submission ID on Accepted or raise RuntimeError otherwise."""
    command = ["/usr/bin/xcrun", "notarytool", "submit", str(path), "--keychain-profile", profile, "--wait", "--output-format", "json"]
    if keychain:
        command += ["--keychain", keychain]
    result = subprocess.run(command, capture_output=True, text=True)
    try:
        outcome = json.loads(result.stdout)
    except ValueError:
        raise RuntimeError(f"공증 결과를 읽지 못했어: {(result.stderr or result.stdout).strip()[-400:]}") from None
    if not isinstance(outcome, dict) or outcome.get("status") != "Accepted":
        outcome = outcome if isinstance(outcome, dict) else {}
        log_command = f"xcrun notarytool log {outcome.get('id')} --keychain-profile {profile}" + (f" --keychain {keychain}" if keychain else "")
        raise RuntimeError(f"공증이 통과하지 못했어({outcome.get('status')}). 자세한 이유: {log_command}")
    return outcome.get("id")


def is_signed(path):
    return subprocess.run(["/usr/bin/codesign", "-dv", str(path)], capture_output=True, text=True).returncode == 0


def build_dmg(app, output, sign_identity="", sign_keychain="", notary_profile="", notary_keychain=""):
    app = Path(app).resolve(strict=True)
    output = Path(output).resolve()
    sidecar = output.with_name(output.name + ".sha256")
    if sys.platform != "darwin":
        raise RuntimeError("DMG 포장은 macOS에서 실행해 줘.")
    if not app.is_dir() or app.name != "Lair.app":
        raise RuntimeError("기존 이름을 유지한 Lair.app을 지정해 줘.")
    if output.suffix.lower() != ".dmg" or output.exists() or output.is_relative_to(app):
        raise RuntimeError("앱 바깥의 아직 없는 .dmg 출력 경로가 필요해.")
    if sidecar.exists():
        raise RuntimeError("기존 DMG 확인 파일이 있어. 새 출력 이름을 지정해 줘.")
    if notary_profile and not sign_identity:
        raise RuntimeError("공증 자격 이름을 줬는데 Developer ID 서명 신원이 없어. 공증은 서명이 있어야 받을 수 있어.")
    if sign_identity and not sign_keychain:
        raise RuntimeError("Developer ID 서명에는 서명 키체인 경로도 줘.")
    with (app / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    if info.get("CFBundleIdentifier") != APP_ID or info.get("CFBundleExecutable") != "Lair":
        raise RuntimeError("기존 앱 식별자와 실행 파일명이 일치하지 않아.")
    executable = app / "Contents/MacOS" / info["CFBundleExecutable"]
    platform = {"arm64": "darwin-arm64", "x86_64": "darwin-x64"}.get(run("/usr/bin/lipo", "-archs", str(executable)).strip())
    if not platform:
        raise RuntimeError("arm64 또는 x64 단일 아키텍처 앱이 필요해.")
    common.check_natives(app / "Contents/Resources/app", platform)
    # Allow unsigned apps only for testing. Require a valid signature if present or if signing or notarization is requested.
    app_signed = is_signed(app)
    if sign_identity or app_signed:
        run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app))
    if sign_identity:
        details = run("/usr/bin/codesign", "-dv", "--verbose=4", str(app))
        if "Authority=Developer ID Application" not in details or "(runtime)" not in details:
            raise RuntimeError("Developer ID와 강화된 실행 환경 서명이 필요해.")
    if notary_profile:
        run("/usr/bin/xcrun", "stapler", "validate", str(app))
        run("/usr/sbin/spctl", "--assess", "--type", "execute", "--verbose=2", str(app))
    output.parent.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix="lair-dmg-") as temporary:
            image, volume = Path(temporary) / "volume.dmg", Path(temporary) / "volume"
            run("/usr/bin/hdiutil", "convert", str(ROOT / "assets/dmg/template.dmg"), "-format", "UDRW", "-o", str(image))
            # Expand the empty image to fit the app with room to spare. UDZO compression removes unused space.
            kilobytes = int(run("/usr/bin/du", "-sk", str(app)).split()[0])
            run("/usr/bin/hdiutil", "resize", "-size", f"{kilobytes * 5 // 4 // 1024 + 40}m", str(image))
            run("/usr/bin/hdiutil", "attach", "-nobrowse", "-noautoopen", "-mountpoint", str(volume), str(image))
            try:
                copied = volume / app.name
                run("/usr/bin/ditto", str(app), str(copied))
                common.check_natives(copied.resolve() / "Contents/Resources/app", platform)
                if sign_identity or app_signed:
                    run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(copied))
                (volume / "Applications").symlink_to("/Applications")
                shutil.rmtree(volume / ".fseventsd", ignore_errors=True)
            finally:
                run("/usr/bin/hdiutil", "detach", str(volume))
            run("/usr/bin/hdiutil", "convert", str(image), "-format", "UDZO", "-o", str(output))
        run("/usr/bin/hdiutil", "verify", str(output))
        notary_id = None
        if sign_identity:
            run("/usr/bin/codesign", "--timestamp", "--sign", sign_identity, "--keychain", sign_keychain, str(output))
            run("/usr/bin/codesign", "--verify", "--strict", str(output))
        if notary_profile:
            notary_id = notary_submit(output, notary_profile, notary_keychain)
            run("/usr/bin/xcrun", "stapler", "staple", str(output))
            run("/usr/bin/xcrun", "stapler", "validate", str(output))
            assessment = subprocess.run(["/usr/sbin/spctl", "-a", "-t", "open", "--context", "context:primary-signature", "-v", str(output)],
                                        capture_output=True, text=True)
            if assessment.returncode != 0 or "Notarized Developer ID" not in assessment.stderr + assessment.stdout:
                raise RuntimeError(f"공증 뒤 DMG 운영체제 평가가 기대와 달라: {(assessment.stderr or assessment.stdout).strip()[-300:]}")
    except BaseException:
        # Remove partial DMGs so they cannot block retries.
        output.unlink(missing_ok=True)
        raise
    digest = hashlib.sha256()
    with output.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    sha256 = digest.hexdigest()
    sidecar.write_text(f"{sha256}  {output.name}\n", encoding="utf-8")
    return {"dmg": str(output), "bytes": output.stat().st_size, "sha256": sha256, "sha256_file": str(sidecar),
            "signature": "developer-id" if sign_identity else "unsigned", "notarized": bool(notary_profile), "notary_id": notary_id}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--app", type=Path, required=True, help="포장 결과의 Lair.app")
    parser.add_argument("--output", type=Path, required=True, help="새로 만들 .dmg 경로")
    args = parser.parse_args()
    env = lambda key: os.environ.get(key, "").strip()
    result = build_dmg(args.app, args.output, env("LAIR_MAC_SIGN_IDENTITY"), env("LAIR_MAC_SIGN_KEYCHAIN"),
                       env("LAIR_MAC_NOTARY_PROFILE"), env("LAIR_MAC_NOTARY_KEYCHAIN"))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError) as error:
        print(f"macOS DMG 포장을 중단했어: {error}", file=sys.stderr)
        sys.exit(1)
