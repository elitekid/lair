# 말풍선 + 글자 로고

원본(글자는 선으로 굳혀 글꼴이 필요 없다). 모양·비율·색은 바꾸지 않는다.

- lair-logo-transparent-light.svg(밝은 바탕), lair-logo-transparent-dark.svg(어두운 바탕): 앱 첫 실행·정보 화면(scripts/brand.mjs), README, 맥 DMG 배경.
- installer-<DPI>.bmp: Windows 설치 첫 화면(scripts/windows-installer.nsi). light 원본의 글자 둘레만 viewBox "82.5 49.7 400 123.636" 으로 잘라 흰 바탕에 그린 24비트 BMP 다.
  크기는 96:110x34, 120:137x42, 144:165x51, 168:192x59, 192:220x68. rsvg-convert -b white 로 PNG 를 만들고 ffmpeg -pix_fmt bgr24 로 바꾼다.
- ../dmg/template.dmg: 맥 DMG 설치 창 배경과 배치를 담은 빈 디스크. scripts/make-dmg-layout.py 로 만든다(생성 파일 커밋).
