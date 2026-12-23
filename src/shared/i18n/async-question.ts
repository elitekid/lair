// Asynchronous question card strings under asyncQuestion.
// Use formal Korean. Send answer submits directly, bypassing the composer.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'asyncQuestion.aria': 'AI가 일을 계속하며 묻는 질문',
  'asyncQuestion.title': '질문 {count}개',
  'asyncQuestion.other': '직접 입력',
  'asyncQuestion.otherAria': '{title} 직접 입력',
  'asyncQuestion.send': '답 보내기',
  'asyncQuestion.sendTitle': '고른 답을 AI에게 바로 보냅니다. 작업 중에는 추가 지시로, 작업이 끝났으면 새 요청으로 보냅니다.',
  'asyncQuestion.sending': '보내는 중…',
  'asyncQuestion.answerLine': '질문: {title}\n답: {answer}',
  'asyncQuestion.foldedQuestion': '이후 AI가 다른 질문을 했습니다. 그 질문에 답하세요.',
  'asyncQuestion.foldedTurn': '이후 대화가 이어졌습니다.',
  'asyncQuestion.foldedAnswered': '보낸 답: {answer}',
  'asyncQuestion.foldedAnsweredPlain': '답을 보냈습니다.',
  'asyncQuestion.expand': '원래 질문 펼치기',
  'asyncQuestion.collapse': '원래 질문 접기',
  'asyncQuestion.menu.sendOne': '이 답 보내기',
  'asyncQuestion.menu.copy': '질문 글 복사',
  'asyncQuestion.blocked': '지금은 보낼 수 없습니다.',
});

const en = defineEn(ko, {
  'asyncQuestion.aria': 'Question the AI asked while it keeps working',
  'asyncQuestion.title': '{count} questions',
  'asyncQuestion.other': 'Type your own',
  'asyncQuestion.otherAria': 'Type your own answer for {title}',
  'asyncQuestion.send': 'Send answer',
  'asyncQuestion.sendTitle': 'Sends the chosen answer straight to the AI. If it is still running it goes as an extra instruction; if it has finished it becomes a new request.',
  'asyncQuestion.sending': 'Sending…',
  'asyncQuestion.answerLine': 'Question: {title}\nAnswer: {answer}',
  'asyncQuestion.foldedQuestion': 'The AI then asked a question it waits on. Please answer that question.',
  'asyncQuestion.foldedTurn': 'The conversation has moved on.',
  'asyncQuestion.foldedAnswered': 'Answer sent: {answer}',
  'asyncQuestion.foldedAnsweredPlain': 'The answer was sent.',
  'asyncQuestion.expand': 'Show original question',
  'asyncQuestion.collapse': 'Hide original question',
  'asyncQuestion.menu.sendOne': 'Send this answer',
  'asyncQuestion.menu.copy': 'Copy question text',
  'asyncQuestion.blocked': 'Cannot send right now.',
});

export const t = makeText(ko, en);
