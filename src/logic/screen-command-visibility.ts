import { SCREEN_AI_COMMANDS, type ScreenAiCommand, type ScreenAiCommandId } from '../shared/screen-ai-commands';

/** Does the command require a visible desktop window for screen dimensions or device access? */
export function screenCommandNeedsVisibleWindow(command: string): boolean {
  const spec: ScreenAiCommand | undefined = Object.hasOwn(SCREEN_AI_COMMANDS, command) ? SCREEN_AI_COMMANDS[command as ScreenAiCommandId] : undefined;
  return spec?.windowVisibility === 'visible';
}
