// Source buttons and email cards below everyday chat replies use replyExtras.
// Use formal Korean.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'replyExtras.sources.label': '출처',
  'replyExtras.sources.more': '+{n} 더 보기',
  'replyExtras.sources.less': '접기',
  'replyExtras.sources.openAria': '{name} 원문 열기',
  'replyExtras.sources.menu.copyUrl': '주소 복사',
  'replyExtras.sources.menu.open': '원문 열기',
  'replyExtras.mail.to': '받는 사람',
  'replyExtras.mail.subject': '제목',
  'replyExtras.mail.copyBody': '본문 복사',
  'replyExtras.mail.copySubject': '제목 복사',
  'replyExtras.mail.openApp': '메일 앱에서 열기',
  'replyExtras.mail.copied': '복사했습니다.',
  'replyExtras.mail.copyFailed': '복사하지 못했습니다.',
  'replyExtras.mail.pasteBody': '본문은 복사해서 붙여 넣으세요.',
  'replyExtras.mail.openFailed': '메일 앱을 열지 못했습니다. {reason}',
});

const en = defineEn(ko, {
  'replyExtras.sources.label': 'Sources',
  'replyExtras.sources.more': '+{n} more',
  'replyExtras.sources.less': 'Show fewer',
  'replyExtras.sources.openAria': 'Open source: {name}',
  'replyExtras.sources.menu.copyUrl': 'Copy link address',
  'replyExtras.sources.menu.open': 'Open original',
  'replyExtras.mail.to': 'To',
  'replyExtras.mail.subject': 'Subject',
  'replyExtras.mail.copyBody': 'Copy body',
  'replyExtras.mail.copySubject': 'Copy subject',
  'replyExtras.mail.openApp': 'Open in mail app',
  'replyExtras.mail.copied': 'Copied.',
  'replyExtras.mail.copyFailed': 'Could not copy.',
  'replyExtras.mail.pasteBody': 'Copy the body and paste it into the message.',
  'replyExtras.mail.openFailed': 'Could not open the mail app. {reason}',
});

export const t = makeText(ko, en);
