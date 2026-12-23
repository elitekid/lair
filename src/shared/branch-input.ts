/**
 * branch-create input. text and attachments prefill the composer on rewind. send submits the first request.
 * For edits, send.text overrides the original message (otherwise reused as in regenerate) and extra overrides the original additional instructions.
 * For edits, attachmentIds selects attachments to retain. Defaults to all.
 * Copying an entire chat with whole set ignores input.
 */
export interface BranchInput { text?: string; attachments?: boolean; send?: { text?: string; extra?: string; attachmentIds?: string[]; allowMissing?: true; check?: true } }
