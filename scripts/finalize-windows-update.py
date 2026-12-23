#!/usr/bin/env python3
"""On Windows, sign a copy of an existing package and generate the update manifest, ZIP and hashes from the final bytes."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile


def packaging_module():
    spec = importlib.util.spec_from_file_location("windows_packaging", Path(__file__).with_name("package-windows-preview.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def installer_module():
    # Reuse uninstaller creation and makensis discovery from package-windows-installer.py.
    spec = importlib.util.spec_from_file_location("windows_installer", Path(__file__).with_name("package-windows-installer.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def is_pe_file(path):
    try:
        with path.open("rb") as stream:
            if stream.read(2) != b"MZ":
                return False
            stream.seek(60)
            offset = int.from_bytes(stream.read(4), "little")
            stream.seek(offset)
            return stream.read(4) == b"PE\0\0"
    except OSError:
        return False


def finalize(args):
    if os.name != "nt":
        raise ValueError("서명과 최종 포장은 Windows에서 실행해 줘.")
    thumbprint = args.publisher_thumbprint.replace(" ", "").upper()
    if not re.fullmatch(r"[0-9A-F]{40}", thumbprint):
        raise ValueError("실제 허용 인증서의 SHA-1 지문 40자리가 필요해.")
    command = json.loads(args.sign_command_json)
    if not isinstance(command, list) or not command or any(not isinstance(part, str) or not part or "\0" in part for part in command) or command.count("{file}") != 1:
        raise ValueError('서명 명령은 실행 파일과 인자의 JSON 배열이며 "{file}" 인자가 하나 필요해.')
    # Use the signing provider's existing session without a shell. Never accept or store keys, certificate files or OTPs.
    signer = shutil.which(command[0])
    if not signer or Path(signer).suffix.lower() != ".exe":
        raise ValueError("서명 명령 첫 인자에 설치된 signtool.exe 등 실행 파일을 지정해 줘.")
    if Path(signer).name.lower() != "signtool.exe":
        raise ValueError("내장 서명 검증에 signtool verify가 필요해. 서명 명령 첫 인자를 SDK signtool.exe로 지정해 줘.")
    command[0] = signer
    source = args.input.resolve(strict=True)
    output = args.output_dir.resolve()
    if output == source or source in output.parents or output.exists():
        raise ValueError("입력 폴더 밖의 새 출력 폴더를 지정해 줘.")
    pack = packaging_module()
    hashes = pack.package_hashes(source)
    manifest_path = source / "package-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("package_sha256") != hashes:
        raise ValueError("입력 전체 파일이 확인표와 달라. 새 Windows 포장 경로로 먼저 준비해 줘.")
    app = source / "resources" / "app"
    build = json.loads((app / "build.json").read_text(encoding="utf-8"))
    package = json.loads((app / "package.json").read_text(encoding="utf-8"))
    if type(build.get("release")) is not int or build["release"] <= 0 or not isinstance(build.get("build"), str) or not build["build"]:
        raise ValueError("꾸러미에 양의 발행 순번 LAIR_RELEASE와 빌드 번호가 필요해.")
    if not isinstance(build.get("updateFeed"), str) or not build["updateFeed"].startswith("https://"):
        raise ValueError("출시 꾸러미에 HTTPS LAIR_UPDATE_FEED가 필요해.")
    # Preserve the input package's storage format version even if the working tree uses a different version.
    info = json.loads((source.parent / f"{source.name}.zip.info.json").read_text(encoding="utf-8"))
    if (info.get("platform") != "win32-x64" or info.get("build") != build["build"]
            or info.get("release") != build["release"] or info.get("version") != package.get("version")
            or info.get("updateFeed") != build["updateFeed"] or type(info.get("storeVersion")) is not int):
        raise ValueError("입력 ZIP 정보가 앱 빌드·발행 순번·버전·갱신 주소와 달라.")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", source.name):
        raise ValueError("꾸러미 폴더 이름에는 영문·숫자·점·밑줄·하이픈만 써 줘.")
    executable = source / "Lair.exe"
    with executable.open("rb") as stream:
        if stream.read(2) != b"MZ":
            raise ValueError("Lair.exe가 PE 실행 파일이 아니야.")
        stream.seek(60)
        offset = int.from_bytes(stream.read(4), "little")
        stream.seek(offset)
        if stream.read(6) != b"PE\0\0\x64\x86":
            raise ValueError("Windows x64 실행 파일이 필요해.")
    output.mkdir(parents=True, exist_ok=False)
    bundle = output / source.name
    shutil.copytree(source, bundle)
    # Sign only the copy and check it against the original full manifest.
    if pack.package_hashes(bundle) != hashes:
        raise ValueError("복사 도중 꾸러미가 바뀌었어. 미완료 결과를 사용하지 마.")
    # Build the replacement Uninstall.exe before collecting signing and manifest entries. The updater installs it after a successful update.
    installer = installer_module()
    installer.build_uninstaller(bundle / "resources" / "installer" / "Uninstall.exe", args.makensis)
    binaries = sorted(path for path in bundle.rglob("*") if path.is_file() and path.suffix.lower() in (".exe", ".dll", ".node") and is_pe_file(path))
    if not binaries:
        raise ValueError("서명할 PE 실행 파일이 없어.")
    for binary in binaries:
        result = subprocess.run([str(binary) if part == "{file}" else part for part in command],
                                creationflags=subprocess.CREATE_NO_WINDOW, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode:
            # Provider output and commands may contain authentication details. Do not log them.
            raise ValueError(f"서명 명령 실패: {binary.relative_to(bundle)} (종료 {result.returncode})")
    # Verify embedded signatures directly because Get-AuthenticodeSignature prefers catalog signatures for some Microsoft DLLs.
    for binary in binaries:
        result = subprocess.run([signer, "verify", "/pa", "/all", "/tw", "/v", str(binary)],
                                creationflags=subprocess.CREATE_NO_WINDOW, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode or b"The signature is timestamped" not in result.stdout:
            raise ValueError(f"AUTHENTICODE_FAILED: {binary.relative_to(bundle)}")
    verify = r"""$ErrorActionPreference = 'Stop'
$files = @($env:LAIR_SIGNED_FILES -split "`n" | Where-Object { $_ })
if ($files.Count -eq 0) { throw 'NO_BINARIES' }
foreach ($file in $files) {
  $hash = [System.Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile((Join-Path $env:LAIR_SIGNED_BUNDLE $file)).GetCertHashString()
  if ($hash -ine $env:LAIR_SIGNED_PUBLISHER) { throw ('PUBLISHER_MISMATCH: ' + $file) }
}
"""
    subprocess.run([pack.system_powershell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", verify],
                   env={**os.environ, "LAIR_SIGNED_BUNDLE": str(bundle), "LAIR_SIGNED_PUBLISHER": thumbprint,
                        "LAIR_SIGNED_FILES": "\n".join(path.relative_to(bundle).as_posix() for path in binaries)},
                   creationflags=subprocess.CREATE_NO_WINDOW, check=True)
    final_hashes = pack.package_hashes(bundle)
    manifest["package_sha256"] = final_hashes
    manifest["app_sha256"] = {name[len("resources/app/"):]: digest for name, digest in final_hashes.items() if name.startswith("resources/app/")}
    manifest["scope"] = "Windows x64 최종 서명·타임스탬프·게시자 확인 후 포장. 설치·갱신 실기 확인은 별도."
    manifest["windows_signing"] = {"publisher_thumbprint": thumbprint, "timestamp_verified": True}
    (bundle / "package-manifest.json").write_text(pack.json_text(manifest), encoding="utf-8")
    archive = output / f"{source.name}.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zipped:
        for path in sorted(bundle.rglob("*")):
            if path.is_file():
                entry = zipfile.ZipInfo.from_file(path, path.relative_to(output).as_posix())
                # Set the creator to Unix (3). On Windows the default is 0, which zip-entries.ts rejects.
                entry.create_system = 3
                entry.compress_type = zipfile.ZIP_DEFLATED
                with path.open("rb") as source, zipped.open(entry, "w") as target:
                    shutil.copyfileobj(source, target, 1024 * 1024)
    digest = pack.digest(archive)
    pack.write_new(archive.with_name(archive.name + ".sha256"), f"{digest}  {archive.name}\n")
    info.update({"zip": archive.name, "sha256": digest, "size": archive.stat().st_size, "executable": "Lair.exe"})
    pack.write_new(archive.with_name(archive.name + ".info.json"), pack.json_text(info))
    return {"folder": str(bundle), "zip": str(archive), "sha256": digest, "windowsExecution": "not-tested"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="package-windows-preview.py가 만든 원본 폴더")
    parser.add_argument("--output-dir", required=True, type=Path, help="서명 사본·최종 ZIP을 둘 새 폴더")
    parser.add_argument("--publisher-thumbprint", required=True, help="발급된 실제 서명 인증서 지문")
    parser.add_argument("--sign-command-json", required=True, help='예: ["signtool.exe","sign","/sha1","실제 지문","/fd","SHA256","/tr","타임스탬프 URL","/td","SHA256","{file}"]')
    parser.add_argument("--makensis", default="makensis", help="갱신 꾸러미에 넣을 제거기를 만드는 NSIS 3 컴파일러")
    print(json.dumps(finalize(parser.parse_args()), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Windows 갱신 포장을 중단했어: {error}", file=sys.stderr)
        sys.exit(1)
