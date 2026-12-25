export interface StalledGroup {
  index: number;
  cpu: number;
  /** Root first, then descendants in breadth-first order. */
  pids: number[];
  commands: string[];
}

interface SandboxFacts {
  bwrap: string;
  restricted: boolean;
  binaryTime: number;
  bwrapTime: number;
  policyTime: number;
  profile: boolean;
}

export interface StalledNative {
  runCommandBytes(file: string, args: readonly string[], timeoutMs: number, locale: string, capBytes: number): Promise<Uint8Array | null>;
  stalledGroups(bytes: Uint8Array, windows: boolean, roots: { pid: number; owner: string }[], due: { session: string; title: string }[]): StalledGroup[];
  stalledSurvivors(bytes: Uint8Array, pids: number[], commands: string[]): Uint8Array;
  groupMember(bytes: Uint8Array, group: number): number;
  sandboxFacts(binary: string, search: string, restriction: string, policy: string, profile: string): Promise<SandboxFacts>;
  bwrapPolicyExists(policy: string, profile: string, target: string): Promise<'exists' | 'none' | 'unknown'>;
}

export const STALLED_NATIVE: readonly (keyof StalledNative)[] = [
  'runCommandBytes', 'stalledGroups', 'stalledSurvivors', 'groupMember', 'sandboxFacts', 'bwrapPolicyExists',
];
