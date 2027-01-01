// Use speech language (ko or en) for reading aloud and recognition prompts independently of UI language.
// Display-only status text belongs in src/shared/i18n/composer.ts. Exclude this file from src/shared/i18n/migrated.ts.
import { uiLanguage } from '../shared/i18n/core.js';

export type SpeechLang = 'ko' | 'en';

const HANGUL = /[ㄱ-ㆎ가-힣]/;

/** Read text containing Hangul in Korean and other text in English. */
export function speechLangOfText(text: string): SpeechLang {
  return HANGUL.test(text) ? 'ko' : 'en';
}

/** Map Korean UI to ko and all others to en. */
export function speechLangOfUi(): SpeechLang {
  return uiLanguage() === 'ko' ? 'ko' : 'en';
}

/** For notices without body text use the last reply's language in that chat or fall back to UI language. */
export function speechLangForNotice(lastReply: string): SpeechLang {
  return lastReply.trim() ? speechLangOfText(lastReply) : speechLangOfUi();
}

/** Resolve dictation ko, en or auto. Auto follows UI language because it predicts the user's speech independently of the last reply. */
export function speechLangOfSetting(setting: string | undefined): SpeechLang {
  return setting === 'ko' || setting === 'en' ? setting : speechLangOfUi();
}

const TEXT = {
  ko: {
    codeSkipped: '코드 생략.',
    tableSkipped: '표 생략.',
    link: '링크',
    image: '이미지',
    askNotice: '확인이 필요합니다. 화면에서 고르세요.',
    failNotice: '요청이 끝나지 못했습니다. 화면에서 확인하세요.',
    stillWorking: '아직 작업 중입니다.',
    sample: '안녕하세요. 이렇게 읽어 드립니다.',
    hint: (terms: string) => `이 대화의 용어: ${terms}.`,
  },
  en: {
    codeSkipped: 'Code skipped.',
    tableSkipped: 'Table skipped.',
    link: 'link',
    image: 'image',
    askNotice: 'Your input is needed. Choose on screen.',
    failNotice: "The request didn't finish. Check the screen.",
    stillWorking: 'Still working on it.',
    sample: 'Hi, this is how I will read.',
    hint: (terms: string) => `Terms in this chat: ${terms}.`,
  },
} as const;

/** Probe for Korean voice availability without speaking this text. */
export const KO_VOICE_PROBE = '안녕';

export const speechText = (lang: SpeechLang) => TEXT[lang];
