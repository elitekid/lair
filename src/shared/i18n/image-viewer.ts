// Enlarged image viewer strings under imageViewer.
// Use formal Korean and show positions as "3 / 12".
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'imageViewer.title': '크게 보기',
  'imageViewer.prev': '이전 그림',
  'imageViewer.next': '다음 그림',
  'imageViewer.position': '{n} / {total}',
  'imageViewer.download': '내려받기',
  'imageViewer.copy': '그림 복사',
  'imageViewer.copied': '그림을 복사했습니다.',
  'imageViewer.copyFailed': '그림을 복사하지 못했습니다.',
  'imageViewer.loading': '그림을 불러오는 중입니다.',
  'imageViewer.loadFailed': '그림을 불러오지 못했습니다.',
  'imageViewer.close': '닫기',
  'imageViewer.zoomOut': '축소',
  'imageViewer.zoomIn': '확대',
  'imageViewer.fit': '화면에 맞춤',
  'imageViewer.actual': '원래 크기',
  'imageViewer.openAsFile': '파일로 열기',
  'imageViewer.openAria': '{name} 크게 보기',
});

const en = defineEn(ko, {
  'imageViewer.title': 'View larger',
  'imageViewer.prev': 'Previous image',
  'imageViewer.next': 'Next image',
  'imageViewer.position': '{n} / {total}',
  'imageViewer.download': 'Download',
  'imageViewer.copy': 'Copy image',
  'imageViewer.copied': 'Image copied.',
  'imageViewer.copyFailed': 'Could not copy the image.',
  'imageViewer.loading': 'Loading image…',
  'imageViewer.loadFailed': 'Could not load the image.',
  'imageViewer.close': 'Close',
  'imageViewer.zoomOut': 'Zoom out',
  'imageViewer.zoomIn': 'Zoom in',
  'imageViewer.fit': 'Fit to screen',
  'imageViewer.actual': 'Actual size',
  'imageViewer.openAsFile': 'Open as file',
  'imageViewer.openAria': 'View {name} larger',
});

export const t = makeText(ko, en);
