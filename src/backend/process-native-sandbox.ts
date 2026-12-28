interface SandboxFacts {
  bwrap: string;
  restricted: boolean;
  binaryTime: number;
  bwrapTime: number;
  policyTime: number;
  profile: boolean;
}

export interface SandboxNative {
  groupMember(bytes: Uint8Array, group: number): number;
  sandboxFacts(binary: string, search: string, restriction: string, policy: string, profile: string): Promise<SandboxFacts>;
  bwrapPolicyExists(policy: string, profile: string, target: string): Promise<'exists' | 'none' | 'unknown'>;
}

export const SANDBOX_NATIVE: readonly (keyof SandboxNative)[] = [
  'groupMember', 'sandboxFacts', 'bwrapPolicyExists',
];
