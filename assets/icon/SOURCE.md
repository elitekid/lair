# 앱 아이콘

## 출처

- 겹친 각진 말풍선 두 개 마크. 40×40 좌표의 `M6 8h18v14H12l-6 5z`(글자색)·`M34 16H18v14h10l6 5z`(`#f08a4b`), 판 바탕 `#232b37`→`#0d1117`, 위 가장자리 옅은 빛, 회색 테두리 선 없음. 말풍선 묶음 너비는 판의 64%, 가운데 정렬(작은 크기에서 꼬리가 보이게).
- `icon.svg`: 꽉 찬 매끈한 모서리 판(Windows·Linux).
- `icon-macos.svg`: 1024 캔버스에 824 판과 그림자(맥 규격).
- `icon-maskable.svg`: `icon.svg` 의 바탕·마크를 모서리 없는 사각형에 둔 것(홈 화면).
- `mark.svg`: 마크만(알림 표지 원본). 웹 탭 아이콘은 `icon.svg` 를 쓴다. 웹·홈페이지의 보안 헤더가 SVG 안 `<style>` 을 막아 화면 밝기에 따라 바뀌는 마크는 어두운 탭에서 묻힌다.

## 생성 파일(`generated/`, 직접 고치지 않는다)

| 파일 | 쓰는 곳 |
| --- | --- |
| `png/{16,24,32,48,64,128,256,512,1024}.png` | Linux hicolor(16~512), 그 밖의 원본 크기 |
| `app.png` | 창·알림(Linux), 꾸러미 |
| `app.ico` | 창·트레이(Windows), 실행 파일 아이콘(`scripts/set-windows-exe-icon.mjs`) |
| `mac-dock.png` | macOS 개발 실행의 Dock 아이콘 |
| `app.icns` | macOS 설치판 번들(`scripts/package-mac-preview.py`) |
| `web/favicon.ico`·`web/icon.svg`(`icon.svg`), `web/apple-touch-icon.png`(`icon-maskable.svg`) | 웹 favicon·홈 화면(`dist/web/icons/`) |
| `web/notification-badge.png` | 웹 작업 화면 알림의 작은 표지(`badge`). 마크만 흰색 단색(겹친 곳은 틈), 투명 바탕 96×96 |
| `source.sha256` | 원본 SVG 넷의 해시. 빌드가 낡은 생성 파일을 막는 데 쓴다 |

## 바꾸는 법

1. 위 원본 SVG 를 바꾼다. 마크 도형(말풍선 좌표)은 `mark.svg` 만 고친다. 다른 SVG 셋의 좌표는 생성기가, 확인 창 마크는 빌드가 거기서 옮겨 쓴다. 화면의 글자 로고는 `scripts/brand.mjs` 하나다.
2. `python3 scripts/make-icons.py` 를 돌린다(`rsvg-convert` 필요: `brew install librsvg`).
3. 생성 파일까지 함께 커밋한다.
