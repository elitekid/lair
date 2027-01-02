import { spokenText } from './speech-rules';

export const spokenKorean = (text: string): string => spokenText('ko', text);
export const spokenEnglish = (text: string): string => spokenText('en', text);
