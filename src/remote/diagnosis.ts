import type { WireText } from '../shared/i18n/wire';
/**
 * Desktop address checks, lair host check and browser connection diagnostics share step names and order.
 * Each view supplies the steps it can check and skips the rest. This module neither runs nor stores checks.
 */
export const DIAGNOSIS_STAGES = ['address', 'tls', 'gate', 'register', 'contract', 'runner', 'engines'] as const;
export type DiagnosisStage = typeof DIAGNOSIS_STAGES[number];

/** ok succeeded, fail failed, guarded stopped at external login, unknown inconclusive, skip unavailable here. */
export type DiagnosisResult = 'ok' | 'fail' | 'guarded' | 'unknown' | 'skip';

export interface DiagnosisStep {
  stage: DiagnosisStage;
  result: DiagnosisResult;
  detail: string;
  /** Wire key and arguments for detail. The receiver displays wireLocal(detailI18n, detail). */
  detailI18n?: WireText;
  /** ISO timestamp of success or failure, displayed to identify stale checks. */
  at?: string;
}

export const DIAGNOSIS_LABEL: Record<DiagnosisStage, string> = {
  address: '주소 연결',
  tls: '보안 연결(HTTPS)',
  gate: '외부 로그인(Access 등)',
  register: '기기 등록',
  contract: '통신 버전',
  runner: '백그라운드 프로세스',
  engines: '엔진 준비',
};

export const DIAGNOSIS_RESULT_LABEL: Record<DiagnosisResult, string> = {
  ok: '됨',
  fail: '안 됨',
  guarded: '외부 로그인에서 멈춤',
  unknown: '확인 못 함',
  skip: '여기서는 확인 못 함',
};

/** Order the supplied results into seven steps and mark missing steps as skip. */
export function fillDiagnosis(known: DiagnosisStep[]): DiagnosisStep[] {
  return DIAGNOSIS_STAGES.map(stage => known.find(step => step.stage === stage) ?? { stage, result: 'skip', detail: '' });
}
