// Official engine installation and update commands.
// Used by installation detection (engine-source.ts), installer copy commands (engine-install.ts) and the manual update tooltip.
// Data only. Keep logic, conditions and user-facing messages elsewhere.
import type { EngineId } from './contracts';

export const ENGINE_COMMANDS: Record<EngineId, { install: { unix: string; windows: string }; update?: string }> = {
  claude: { install: { unix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'irm https://claude.ai/install.ps1 | iex' } },
  codex: { install: { unix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' } },
  grok: { install: { unix: 'curl -fsSL https://x.ai/cli/install.sh | bash', windows: 'irm https://x.ai/cli/install.ps1 | iex' } },
  opencode: { install: { unix: 'npm install -g --allow-scripts=opencode-ai opencode-ai', windows: 'npm install -g --allow-scripts=opencode-ai opencode-ai' } },
  agy: { install: { unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', windows: 'irm https://antigravity.google/cli/install.ps1 | iex' }, update: 'agy update' },
  qwen: { install: { unix: 'npm install -g --allow-scripts=@qwen-code/qwen-code @qwen-code/qwen-code', windows: 'npm install -g --allow-scripts=@qwen-code/qwen-code @qwen-code/qwen-code' } },
  kiro: { install: { unix: 'curl -fsSL https://cli.kiro.dev/install | bash', windows: "irm 'https://cli.kiro.dev/install.ps1' | iex" } },
  gemini: { install: { unix: 'npm install -g @google/gemini-cli', windows: 'npm install -g @google/gemini-cli' } },
  copilot: { install: { unix: 'npm install -g @github/copilot', windows: 'winget install GitHub.Copilot' } },
  cursor: { install: { unix: 'curl https://cursor.com/install -fsS | bash', windows: "irm 'https://cursor.com/install?win32=true' | iex" } },
};
