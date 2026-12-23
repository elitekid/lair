// Result file cards below everyday chat replies use replyFiles.
// Use formal Korean.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'replyFiles.label': '이번 답이 만든 파일',
  'replyFiles.preview': '미리보기',
  'replyFiles.previewAria': '{name} 미리보기',
  'replyFiles.more': '+{n} 더 보기',
  'replyFiles.capped': '이 밖에 {n}개가 더 있습니다.',
  'replyFiles.fold': '접기',
  'replyFiles.source': '이번 답의 결과 파일',
  'replyFiles.thumbAria': '{name} 크게 보기',
  'replyFiles.enlarge': '크게 보기',
});

const en = defineEn(ko, {
  'replyFiles.label': 'Files made by this reply',
  'replyFiles.preview': 'Preview',
  'replyFiles.previewAria': 'Preview {name}',
  'replyFiles.more': '+{n} more',
  'replyFiles.capped': '{n} more not shown.',
  'replyFiles.fold': 'Show less',
  'replyFiles.source': 'Result file of this reply',
  'replyFiles.thumbAria': 'View {name} larger',
  'replyFiles.enlarge': 'View larger',
});

export const t = makeText(ko, en);
