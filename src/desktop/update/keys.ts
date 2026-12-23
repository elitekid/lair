// Public keys for update feed verification. Map keyId to an Ed25519 public key (base64 SPKI DER).
// Keep private keys outside the repository. For rotation, distribute a build containing the new key before signing subsequent builds with it.
export const UPDATE_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  // Initial signing key.
  'preview-1': 'MCowBQYDK2VwAyEAWyvpg90i+xtp0vvDBopKo7IvA/rMo4VTSTbHbGUeuwk=',
};
