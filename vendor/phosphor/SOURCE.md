# Phosphor Icons

- 공식 원본: [phosphor-icons/core](https://github.com/phosphor-icons/core)
- 공식 라이선스: [LICENSE](https://github.com/phosphor-icons/core/blob/main/LICENSE) (MIT)
- 이 저장소에 넣은 부분:
  - `src/renderer/icons.ts`: Phosphor Regular path 맵(인라인). 직접 고치지 않고 원본에서 생성한다.
  - `src/renderer/assets/icon-sets/*.json`: thin·light·bold·fill·duotone 의 path. `scripts/gen-icon-sets.mjs` 가 개발 의존성 `@phosphor-icons/core` 에서 생성한다.
  - `src/renderer/lair/icons/circle-notch.svg`: circle-notch Regular SVG. 빌드가 `dist/renderer/icons/ui/circle-notch.svg`로 복사한다.
- 선택 자산의 정확한 upstream tag/commit은 기록하지 않았다. 공식 원본과 선택한 파일이 일치하는지는 이 출처 기록만으로 확인할 수 없다.
- 고지: 아이콘 SVG 안에 넣지 않고 `dist/renderer/LICENSE-phosphor.txt`로 동봉한다.
