// Centralize argument checks that promote view requests to change. The policy table in src/shared/request-policy.ts stores fixed fields per kind.
// The gateway, connected app forwarding, web and AI app actions share these checks.

/** skills-list with refresh set to true starts the engine to reload skills, so it requires change access. View-only devices see cached lists. Input validation accepts only booleans. */
export function requestRaisedToChange(request: unknown): boolean {
  const value = request as { kind?: unknown; refresh?: unknown } | null | undefined;
  return value?.kind === 'skills-list' && value.refresh === true;
}

/** read-github with seen set to true clears the app-wide check failure indicator and requires change access. refresh and read-pr-draft sync GitHub results as part of a read and retain view access. Also recognize 'true' and 1 from AI app actions. */
export function changesRaisedToChange(action: unknown): boolean {
  const value = action as { kind?: unknown; seen?: unknown } | null | undefined;
  return value?.kind === 'read-github' && (value.seen === true || value.seen === 'true' || value.seen === 1);
}
