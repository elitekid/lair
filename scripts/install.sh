#!/bin/sh
# curl -fsSL https://updates.lair.one/install.sh | sh
# For fresh installs only. The app handles subsequent updates.

fail() {
    printf 'Lair 설치 중단 — %s\n' "$*" >&2
    exit 1
}

require() {
    for tool do
        command -v "$tool" >/dev/null 2>&1 || fail "$tool 명령이 필요합니다."
    done
}

download() {
    curl -q -fsSL --proto '=https' --proto-redir '=https' --globoff -o "$2" "$1" ||
        fail "$1 다운로드에 실패했습니다."
}

cleanup() {
    status=$?
    trap - 0
    trap '' HUP INT TERM
    if [ -n "$stage" ]; then
        rm -rf "$stage" || status=1
    fi
    if [ -n "$volume" ] && [ -d "$volume" ]; then
        if ! hdiutil detach "$volume" >/dev/null; then
            printf '디스크를 해제하지 못해 임시 폴더를 보존했습니다. %s\n' "$tmp" >&2
            exit 1
        fi
    fi
    rm -rf "$tmp" || status=1
    exit "$status"
}

check_absent() {
    for path do
        if [ -e "$path" ] || [ -L "$path" ]; then
            # The .tar.gz releases from 0.42.0 through 0.43.0 lack in-app updates.
            [ "$path" != "${HOME:-}/.local/opt/lair" ] ||
                fail "$path 경로가 이미 있습니다. 기존 설치를 유지합니다. 갱신은 Lair에서 확인하세요. 0.42.0~0.43.0은 앱 안에서 갱신되지 않으니 Lair를 끄고 이 폴더를 옮긴 뒤 다시 실행하세요. 대화와 설정은 ~/.config/Lair에 그대로 남습니다."
            fail "$path 경로가 이미 있습니다. 기존 설치를 유지합니다. 갱신은 Lair에서 확인하세요."
        fi
    done
}

check_install() {
    check_absent "$destination"
    # Always check the target, signatures and hashes, even for test paths.
    [ -z "${LAIR_INSTALL_DIR:-}" ] || return 0
    if [ "$os" = Darwin ]; then
        check_absent /Applications/Lair.app "$HOME/Applications/Lair.app" \
            "/Applications/Lair Preview.app" "$HOME/Applications/Lair Preview.app"
        process='Lair|Lair Preview'
    else
        check_absent /opt/lair /opt/lair-preview /usr/bin/lair "$HOME/.local/opt/lair"
        if command -v dpkg-query >/dev/null 2>&1; then
            for package in lair lair-preview; do
                state=$(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null || :)
                case "$state" in
                    ''|not-installed|config-files) ;;
                    *) fail "$package 패키지가 이미 있습니다. 갱신은 Lair에서 확인하세요." ;;
                esac
            done
        fi
        if command -v rpm >/dev/null 2>&1 && rpm -q lair >/dev/null 2>&1; then
            fail "lair 패키지가 이미 있습니다. 갱신은 Lair에서 확인하세요."
        fi
        process='lair|lair-preview'
    fi
    require pgrep
    if pgrep -x "$process" >/dev/null; then
        fail "Lair가 실행 중입니다. 갱신은 실행 중인 앱에서 확인하세요."
    else
        [ "$?" -eq 1 ] || fail "Lair 실행 여부를 확인할 수 없습니다."
    fi
}

prepare_stage() {
    mkdir -p "$parent"
    stage=$(mktemp -d "$parent/.lair-install.XXXXXXXX")
}

verify_mac() {
    artifact=$1
    if [ -d "$artifact" ]; then
        codesign --verify --deep --strict "$artifact" || fail "앱 서명이 유효하지 않습니다."
        set -- --type execute
    else
        codesign --verify --strict "$artifact" || fail "DMG 서명이 유효하지 않습니다."
        set -- --type open --context context:primary-signature
    fi
    details=$(codesign -dv --verbose=4 "$artifact" 2>&1) || fail "서명 정보를 읽지 못했습니다."
    team=$(printf '%s\n' "$details" | sed -n 's/^TeamIdentifier=//p')
    digest=$(printf '%s' "$team" | shasum -a 256)
    [ "${digest%% *}" = 61acf76052a995b12517fb5d2e555c0cc4018723e59390d048ef9eac4d6aa7c2 ] ||
        fail "Lair 서명 팀이 일치하지 않습니다."
    assessment=$(spctl --assess --verbose=2 "$@" "$artifact" 2>&1) ||
        fail "macOS가 서명을 승인하지 않았습니다."
    case "$assessment" in
        *'source=Notarized Developer ID'*) ;;
        *) fail "Apple 공증을 확인하지 못했습니다." ;;
    esac
}

mac_field() {
    # Compare the exact single line, including the trailing newline stripped by command substitution.
    plutil -extract "$1" raw -expect string -n -o - "$tmp/payload" > "$tmp/field" || return 1
    value=$(cat "$tmp/field") || return 1
    case "$value" in
        *[!0-9a-fTZ.-]*) return 1 ;;
    esac
    printf '%s' "$value" | cmp -s - "$tmp/field" || return 1
    printf '%s\n' "$value" | grep -Ex "$2"
}

install_mac() {
    require plutil shasum codesign spctl hdiutil ditto
    parent=${LAIR_INSTALL_DIR:-/Applications}
    if [ -z "${LAIR_INSTALL_DIR:-}" ] && [ ! -w /Applications ]; then
        parent=$HOME/Applications
    fi
    destination=$parent/Lair.app
    check_install
    download "$base/lair.json" "$tmp/feed"
    # Use only numeric versions and build tags in URLs. Trust the DMG and app based on notarization and signing team.
    plutil -extract payload raw -expect string -o - "$tmp/feed" > "$tmp/payload" ||
        fail "배포 정보를 읽지 못했습니다."
    version=$(mac_field version '[0-9]+\.[0-9]+\.[0-9]+') || fail "버전 형식이 잘못되었습니다."
    build=$(mac_field "assets.darwin-$arch.build" '[0-9]{8}T[0-9]{6}Z-[0-9a-f]{10}') ||
        fail "이번 판의 darwin-$arch 설치 파일을 배포 정보에서 찾지 못했습니다."

    name=Lair-$version-darwin-$arch.dmg
    url=$base/darwin-$arch/dmg/$build/$name
    dmg=$tmp/$name
    download "$url.sha256" "$tmp/checksum"
    download "$url" "$dmg"
    digest=$(shasum -a 256 < "$dmg")
    printf '%s  %s\n' "${digest%% *}" "$name" | cmp -s - "$tmp/checksum" ||
        fail "DMG의 SHA-256 또는 파일 이름이 일치하지 않습니다."
    verify_mac "$dmg"

    volume=$tmp/volume
    hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$volume" "$dmg" >/dev/null
    app=$volume/Lair.app
    [ -d "$app" ] && [ ! -L "$app" ] || fail "DMG에 Lair.app이 없습니다."
    verify_mac "$app"
    info=$app/Contents/Info.plist
    [ "$(plutil -extract CFBundleIdentifier raw "$info")" = dev.lair.desktop ] ||
        fail "앱 번들 식별자가 일치하지 않습니다."
    [ "$(plutil -extract CFBundleShortVersionString raw "$info")" = "$version" ] ||
        fail "앱 버전이 배포 정보와 다릅니다."
    prepare_stage
    ditto "$app" "$stage/Lair.app"
    hdiutil detach "$volume" >/dev/null
    volume=
    codesign --verify --deep --strict "$stage/Lair.app" || fail "복사한 앱의 서명 검증에 실패했습니다."
    check_install
    mv -n "$stage/Lair.app" "$parent/"
    [ ! -d "$stage/Lair.app" ] || fail "기존 앱을 유지했습니다."
}

linux_asset() {
    # The preview-1 public key from src/desktop/update/keys.ts. Reserializing the payload invalidates the signature.
    python3 -I - "$tmp" "$1" <<'PY'
import base64
import json
import re
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1])
key = sys.argv[2]
try:
    feed = json.loads((root / "feed").read_text(encoding="utf-8"))
    if type(feed["format"]) is not int or feed["format"] != 1 or feed["keyId"] != "preview-1":
        sys.exit("지원하지 않는 Lair 배포 형식 또는 서명 키입니다.")
    payload = feed["payload"].encode("utf-8")
    (root / "payload").write_bytes(payload)
    (root / "signature").write_bytes(base64.b64decode(feed["signature"], validate=True))
    (root / "key.der").write_bytes(base64.b64decode(
        "MCowBQYDK2VwAyEAWyvpg90i+xtp0vvDBopKo7IvA/rMo4VTSTbHbGUeuwk="))
    result = subprocess.run([
        "openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", "key.der",
        "-rawin", "-in", "payload", "-sigfile", "signature",
    ], cwd=str(root), stdout=subprocess.DEVNULL)
    if result.returncode:
        sys.exit("Lair 배포 서명 검증에 실패했습니다. Ed25519를 지원하는 OpenSSL 3이 필요합니다.")

    assets = json.loads(payload)["assets"]
    # A verified feed without an .rpm: status 3 makes the caller use the .tar.gz.
    if key.endswith("-rpm") and key not in assets:
        sys.exit(3)
    asset = assets[key]
    url, digest = asset["url"], asset["sha256"]
    suffix = ".deb" if key.endswith("-deb") else ".rpm" if key.endswith("-rpm") else ".tar.gz"
    if not re.fullmatch(r"https://updates\.lair\.one/[A-Za-z0-9._~+%/-]+", url) or not url.endswith(suffix):
        sys.exit("Lair 설치 파일 주소가 잘못되었습니다.")
    if not re.fullmatch("[0-9a-fA-F]{64}", digest):
        sys.exit("Lair 설치 파일의 SHA-256 형식이 잘못되었습니다.")
    print(url, digest.lower())
except (AttributeError, KeyError, TypeError, ValueError, OSError) as error:
    sys.exit("Lair 배포 정보를 확인하지 못했습니다. " + str(error))
PY
}

install_linux() {
    libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || libc=
    case "$libc" in
        "glibc "[0-9]*) ;;
        *) fail "glibc를 확인할 수 없습니다. Linux에서는 glibc 환경만 지원합니다." ;;
    esac
    require python3 openssl sha256sum
    parent=${LAIR_INSTALL_DIR:-"$HOME/.local/opt"}
    destination=$parent/lair
    check_install
    key=linux-$arch
    file=$tmp/lair.tar.gz
    set --
    if [ -z "${LAIR_INSTALL_DIR:-}" ] && [ -f /etc/debian_version ] && command -v apt-get >/dev/null 2>&1; then
        set -- apt-get install -y --no-remove --no-upgrade "$tmp/lair.deb"
        if [ "$(id -u)" != 0 ]; then
            if command -v sudo >/dev/null 2>&1 && sudo -l "$@" >/dev/null; then
                set -- sudo "$@"
            else
                printf '%s\n' 'apt-get 권한이 없어 사용자 폴더에 설치합니다.'
                set --
            fi
        fi
        if [ "$#" -gt 0 ]; then
            key=$key-deb
            file=$tmp/lair.deb
            destination=/opt/lair
        fi
    elif [ -z "${LAIR_INSTALL_DIR:-}" ] && [ ! -f /etc/debian_version ] && command -v rpm >/dev/null 2>&1 &&
        # Image-based systems keep /usr read-only for dnf and zypper.
        [ ! -e /run/ostree-booted ] && ! command -v transactional-update >/dev/null 2>&1; then
        if command -v dnf >/dev/null 2>&1; then
            # The file is checked against the signed feed below, so it needs no GPG signature.
            # Only the local file is exempt; dependencies from repositories stay signature checked.
            set -- dnf install -y --setopt=localpkg_gpgcheck=0 "$tmp/lair.rpm"
        elif command -v zypper >/dev/null 2>&1; then
            set -- zypper --non-interactive install --allow-unsigned-rpm "$tmp/lair.rpm"
        fi
        if [ "$#" -gt 0 ] && [ "$(id -u)" != 0 ]; then
            if command -v sudo >/dev/null 2>&1 && sudo -l "$@" >/dev/null; then
                set -- sudo "$@"
            else
                printf '%s\n' '패키지 설치 권한이 없어 사용자 폴더에 설치합니다.'
                set --
            fi
        fi
        if [ "$#" -gt 0 ]; then
            key=$key-rpm
            file=$tmp/lair.rpm
            destination=/opt/lair
        fi
    fi
    download "$base/lair.json" "$tmp/feed"
    if linux_asset "$key" > "$tmp/asset"; then
        :
    else
        [ "$?" -eq 3 ] || exit 1
        printf '%s\n' '이번 판에는 rpm 패키지가 없어 사용자 폴더에 설치합니다.'
        set --
        key=linux-$arch
        file=$tmp/lair.tar.gz
        destination=$parent/lair
        linux_asset "$key" > "$tmp/asset"
    fi
    read -r url expected < "$tmp/asset"
    download "$url" "$file"
    digest=$(sha256sum < "$file")
    [ "${digest%% *}" = "$expected" ] || fail "설치 파일의 SHA-256이 일치하지 않습니다."

    if [ "$#" -gt 0 ]; then
        check_install
        "$@"
    else
        require tar
        prepare_stage
        # package-linux-preview.py places lair directly under lair-<version>-linux-<CPU>/.
        tar -xzf "$file" -C "$stage" --strip-components=1 --no-same-owner
        [ -f "$stage/lair" ] && [ -x "$stage/lair" ] || fail "설치 파일에 lair 실행 파일이 없습니다."
        check_install
        mv -nT "$stage" "$destination"
        [ ! -d "$stage" ] || fail "기존 설치 폴더를 유지했습니다."
        stage=
        if ! command -v unshare >/dev/null 2>&1; then
            printf '%s\n' "주의 — unshare가 없어 사용자 네임스페이스를 확인하지 못했습니다. 실행이 제한되면 $destination/README-LINUX.txt의 chrome-sandbox 권한 안내를 확인하세요." >&2
        elif ! unshare -Ur true 2>/dev/null; then
            fail "$destination 폴더에 파일을 배치했지만 사용자 네임스페이스를 만들 수 없습니다. 관리자에게 $destination/README-LINUX.txt를 참고해 $destination/chrome-sandbox의 소유자를 root로, 권한을 4755로 설정해 달라고 요청하세요."
        fi
    fi
}

main() {
    set -eu
    export LC_ALL=C
    base=https://updates.lair.one
    os=$(uname -s)
    cpu=$(uname -m)
    case "$os-$cpu" in
        Darwin-arm64) arch=arm64 ;;
        # A shell running under Rosetta reports x86_64 on Apple Silicon.
        Darwin-x86_64) if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=arm64; else arch=x64; fi ;;
        Linux-x86_64|Linux-amd64) arch=x64 ;;
        Linux-aarch64|Linux-arm64) arch=arm64 ;;
        *) fail "지원하지 않는 OS·CPU입니다. $os ($cpu). macOS arm64·x64, Linux x64·arm64만 지원합니다." ;;
    esac
    case "${LAIR_INSTALL_DIR:-${HOME:-}}" in
        /*) ;;
        *) fail "설치 폴더는 절대 경로여야 합니다." ;;
    esac
    require curl mktemp
    stage=
    volume=
    tmp=$(mktemp -d /tmp/lair-install.XXXXXXXX)
    trap cleanup 0
    trap 'exit 1' HUP INT TERM
    if [ "$os" = Darwin ]; then
        install_mac
    else
        install_linux
    fi
    printf 'Lair 설치 완료 — %s\n' "$destination"
}

# Wait until the full piped script has been read and keep its input away from subprocesses.
main </dev/null
