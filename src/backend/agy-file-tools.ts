import { sep } from 'node:path';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { findFilesNative } from './checkpoint-native';
import type { AppTool } from './engine-contract';

/** root bounds what the tools may read. base is the worker's folder inside it, where relative paths start. */
export function agyFileTools(root: string, base: string, language: InstructionLanguage): AppTool[] {
  const t = engineText(ENGINE_TEXT.agyFiles, language);
  const common = {
    path: { type: 'string', description: t.path },
    name: { type: 'string', description: t.name },
  };
  const run = async (search: boolean, args: Record<string, unknown>, signal: AbortSignal) => {
    const { path = '', name = '', pattern = '' } = args;
    if (typeof path !== 'string') return { text: t.missing, isError: true };
    if (typeof name !== 'string' || typeof pattern !== 'string') return { text: t.pattern, isError: true };
    const out = await findFilesNative({
      root, base, path, name, search, pattern, recursive: args.recursive === true,
      regex: args.regex === true, sensitive: args.case_sensitive === true,
    }, signal);
    if (out.status !== 'ok') return { text: t[out.status], isError: true };
    let offset = 0;
    const lines = out.paths.map((file, i) => {
      const absolute = file.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      if (!search) return absolute + (out.values[i] === 2 ? sep : out.values[i] === 3 ? ` (${t.link})` : '');
      const start = offset;
      offset += out.values[2 * i + 1];
      return `${absolute}:${out.values[2 * i]}: ${out.text.slice(start, offset)}`;
    });
    if (!lines.length) lines.push(t.empty);
    if (out.skipped) lines.push(t.skipped);
    if (out.truncated) lines.push(t.truncated);
    return { text: lines.join('\n') };
  };
  return [{
    name: 'list_files', description: t.list, annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { ...common, recursive: { type: 'boolean' } }, additionalProperties: false },
    call: (args, signal) => run(false, args, signal),
  }, {
    name: 'search_files', description: t.search, annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {
      ...common, pattern: { type: 'string', minLength: 1 }, regex: { type: 'boolean' }, case_sensitive: { type: 'boolean' },
    }, required: ['pattern'], additionalProperties: false },
    call: (args, signal) => run(true, args, signal),
  }];
}
