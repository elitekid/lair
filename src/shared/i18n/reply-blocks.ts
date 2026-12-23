// Table and chart switching and checklists in everyday chat replies use replyBlocks.
// Use formal Korean and show progress as "3/8 complete".
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'replyBlocks.checkProgress': '{done}/{total} 완료',
  'replyBlocks.checkWaiting': '답을 다 받은 뒤 체크할 수 있습니다',
  'replyBlocks.viewGroup': '표 보기 방식',
  'replyBlocks.viewTable': '표',
  'replyBlocks.viewChart': '차트',
  'replyBlocks.chartAria': '{columns} 차트',
});

const en = defineEn(ko, {
  'replyBlocks.checkProgress': '{done}/{total} done',
  'replyBlocks.checkWaiting': 'You can check items once the reply has finished',
  'replyBlocks.viewGroup': 'Table view',
  'replyBlocks.viewTable': 'Table',
  'replyBlocks.viewChart': 'Chart',
  'replyBlocks.chartAria': 'Chart of {columns}',
});

export const t = makeText(ko, en);
