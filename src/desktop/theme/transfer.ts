import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDirectory, exportThemesPackage, openThemesPackage, safeId } from '../../backend/transfer/package';
import { transferFolder, transferPackageId } from '../../host/transfer-files';
import { registerThemeTransfer } from '../../host/remote-channels/files';
import { requireAssets } from '../assets-native';
import { importNameStem } from '../../logic/theme-values';
import { TRANSFER_PACKAGE_MAX_BYTES, type ThemeTransferRequest, type TransferApplyResult, type TransferPreview } from '../../shared/requests/transfer';
import { THEME_LIMITS, THEME_PACKAGE, type ThemeSnapshot } from '../../shared/theme-catalog';
import type { createThemePackage } from './package';

type Dependencies = Pick<ReturnType<typeof createThemePackage>, 'exportTheme' | 'inspectPackage' | 'commitImports' | 'discardImport'> & {
  root: string;
  read(): Promise<ThemeSnapshot>;
};

export type ThemeFlowRequest = ThemeTransferRequest | { kind: 'location'; packageId: string };

interface Flow {
  owner: string;
  ids: string[];
  side: 'in' | 'out';
  scope: Promise<string>;
  release?: () => void;
  timer: ReturnType<typeof setTimeout>;
  staged: Map<string, string>;
  preview?: TransferPreview & { themeNames: string[] };
  pending?: Promise<unknown>;
  applying?: boolean;
  closing?: Promise<void>;
  result?: TransferApplyResult;
}

// Pruv transition table. The build checks all combinations in operation, direction and stage order.
const flowSteps = '000000111111222222222222000000430000000000550005000000550766';

function nextStep(flow: Flow, op: number): number {
  // Preparation, preview, processing, applying, post-apply cleanup and completion.
  const phase = flow.applying ? (flow.result ? 4 : 3) : flow.result ? 5 : flow.pending ? 2 : flow.preview ? 1 : 0;
  const incoming = flow.side === 'in';
  return Number(flowSteps[(op * 2 + Number(incoming)) * 6 + phase]);
}

// Pruv defines two limit errors and visible and allowed options for new and existing names. The first option is the default.
const importLabels = ["too-large","too-many","new","create","copy","skip","same-name","copy","skip"] as const;
const [large, many, fresh, create, copy, skip, duplicate, copyExisting, skipExisting] = importLabels;

// Only locale conversion and UTF-16 length calculation happen here, once per suffix digit count.
function previewNames(installed: string[], titles: string[]): Array<{ same: boolean; copyTitle: string }> {
  const api = requireAssets();
  if ([...installed, ...titles].some(title => /[\uD800-\uDFFF]/u.test(title))) throw new Error('invalid-args');
  const width = 1 + String(installed.length + titles.length + 1).length;
  const keys: string[] = [];
  for (const title of titles) {
    keys.push(title.toLocaleLowerCase());
    for (let digits = 1; digits < width; digits++) keys.push(importNameStem(title, digits + 3).toLocaleLowerCase());
  }
  const plan = api.importNames(installed.map(title => title.toLocaleLowerCase()), keys, width);
  return titles.map((title, i) => {
    const index = Math.abs(plan[i]);
    const suffix = ' (' + index + ')';
    return { same: plan[i] < 0, copyTitle: index === 1 ? title : importNameStem(title, suffix.length) + suffix };
  });
}

export function createThemeTransfer(deps: Dependencies) {
  const flows = new Map<string, Flow>();

  async function clean(id: string, flow: Flow): Promise<void> {
    const staged = [...flow.staged.values()];
    await Promise.all([
      flow.scope.then(scope => rm(scope, { recursive: true, force: true })),
      ...staged.map(stage => deps.discardImport(stage, id)),
    ]);
    flow.staged.clear();
  }

  function discard(id: string, flow: Flow): Promise<void> {
    flow.closing ??= (async () => {
      clearTimeout(flow.timer);
      try {
        await flow.pending?.catch(() => undefined);
        await clean(id, flow);
      } finally { flow.release?.(); flows.delete(id); }
    })();
    return flow.closing;
  }

  function expire(id: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const flow = flows.get(id);
      if (flow) void discard(id, flow).catch(() => undefined);
    }, THEME_PACKAGE.stagingMs);
    timer.unref();
    return timer;
  }

  async function stagingRoot(): Promise<string> {
    return ensureDirectory(await ensureDirectory(deps.root, 'transfer'), 'theme-staging');
  }

  async function withScratch<T>(run: (scratch: string) => Promise<T>): Promise<T> {
    const scratch = await ensureDirectory(await stagingRoot(), randomUUID());
    try { return await run(scratch); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  }

  async function pack(id: string, ids: string[], destination: string) {
    return withScratch(async scratch => {
      const paths: string[] = [];
      let bytes = 0;
      for (const themeId of ids) {
        const path = join(scratch, safeId(themeId) + '.lairtheme');
        const made = await deps.exportTheme(themeId, path);
        if (!made.ok) throw Object.assign(new Error(made.code), { code: made.code });
        bytes += (await stat(path)).size;
        if (bytes > TRANSFER_PACKAGE_MAX_BYTES) throw Object.assign(new Error('transfer-too-large'), { code: 'too-large' });
        paths.push(path);
      }
      return exportThemesPackage(deps.root, id, destination, ids, paths);
    });
  }

  async function inspect(id: string, flow: Flow, source: string) {
    return withScratch(async scratch => {
      const pkg = await openThemesPackage(source);
      try {
        const { manifest } = pkg;
        if (manifest.kind !== 'themes' || manifest.themes?.length !== flow.ids.length ||
          flow.ids.some((key, i) => key !== manifest.themes?.[i])) throw new Error('invalid-args');
        const rows = (await deps.read()).themes;
        const names = rows.map(row => row.name);
        const preview: TransferPreview & { themeNames: string[] } = { packageId: id, kind: 'themes', source: manifest.source,
          totalBytes: pkg.size, themeNames: names, needsValue: [], items: [] };
        const incoming: Array<Pick<TransferPreview['items'][number], 'key' | 'title' | 'bytes' | 'theme'>> = [];
        const order = requireAssets().blobOrder(flow.ids.map(key => key + '.lairtheme'), manifest.blobs.map(item => item.name));
        if (!order) throw new Error('invalid-args');
        for (const [i, key] of flow.ids.entries()) {
          const blob = manifest.blobs[order[i]];
          const path = join(scratch, blob.name);
          await pkg.extract(blob, path);
          try {
            const inspected = await deps.inspectPackage(path, id);
            if (!inspected.ok) throw new Error(inspected.code);
            flow.staged.set(key, inspected.preview.packageId);
            incoming.push({ key, title: inspected.preview.name, bytes: blob.bytes, theme: inspected.preview });
          } finally { await rm(path, { force: true }); }
        }
        const planned = previewNames(names, incoming.map(row => row.title));
        for (const [i, row] of incoming.entries()) {
          const { same, copyTitle } = planned[i];
          preview.items.push({ key: row.key, itemKind: 'theme', title: row.title, bytes: row.bytes, theme: row.theme,
            updatedAt: manifest.source.sentAt, state: same ? duplicate : fresh,
            choices: same ? [copyExisting, skipExisting] : [create, copy, skip],
            defaultChoice: same ? copyExisting : create, copyTitle });
        }
        return preview;
      } finally { await pkg.close(); }
    });
  }

  async function apply(id: string, flow: Flow, request: Extract<ThemeTransferRequest, { kind: 'apply' }>) {
    const preview = flow.preview;
    if (!preview || request.confirmed !== true || !Array.isArray(request.choices) || request.choices.length > preview.items.length) throw new Error('invalid-args');
    const edits = request.choices;
    let order: number[] | undefined;
    if (edits.length) {
      const api = requireAssets();
      const allowed: string[] = [];
      const ends = preview.items.map(row => allowed.push(...row.choices));
      try {
        order = api.transferChoices(flow.ids, edits.map(item => item?.key), edits.map(item => item?.choice), allowed, ends);
      } catch (error) {
        // Native argument conversion also rejects invalid choices.
        if (edits.every(item => typeof item?.key === 'string' && typeof item?.choice === 'string')) throw error;
        throw new Error('invalid-args');
      }
      if (order.length !== preview.items.length) throw new Error('invalid-args');
    }
    const choices = preview.items.map((row, i) => {
      const index = order?.[i] ?? -1;
      return index < 0 ? row.defaultChoice : edits[index].choice;
    });
    const result: TransferApplyResult = { packageId: id, changes: { notes: [], boards: [] }, undoId: null,
      counts: { create: 0, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [] };
    const selected = preview.items.flatMap(({ key }, i) => choices[i] === 'skip' ? [] : [{ packageId: flow.staged.get(key)! }]);
    const committed = await deps.commitImports(selected, id);
    let next = 0;
    for (const [i, choice] of choices.entries()) {
      const { key } = preview.items[i];
      const item: TransferApplyResult['items'][number] & { name?: string } = { key, choice, localId: null };
      if (choice !== 'skip') {
        const saved = committed[next++];
        if (saved.ok) {
          item.localId = saved.imported.id;
          item.name = saved.imported.name;
        } else {
          const limit = saved.code === large || saved.code === many;
          item.errorCode = limit ? 'limit' : 'write-failed';
        }
      }
      if (!item.errorCode) result.counts[choice]++;
      result.items.push(item);
    }
    flow.result = result;
    flow.preview = undefined;
    await clean(id, flow);
    if (!flow.closing) {
      clearTimeout(flow.timer);
      flow.timer = expire(id);
    }
    return result;
  }

  return async (owner: string, input: unknown): Promise<unknown> => {
    if (!input || typeof input !== 'object') throw new Error('invalid-args');
    const request = input as ThemeFlowRequest;
    if (request.kind === 'candidates') return (await deps.read()).themes.map(theme => ({ id: theme.id, title: theme.name }));
    const id = transferPackageId(request.packageId).toLowerCase();
    let flow = flows.get(id);
    if (flow && flow.owner !== owner) throw new Error('invalid-args');
    if (request.kind === 'reserve' || request.kind === 'export' || request.kind === 'export-file') {
      const { ids } = request;
      if (flow || !Array.isArray(ids) || !ids.length || ids.length > THEME_LIMITS.maxThemes) throw new Error('invalid-args');
      const single = request.kind === 'export-file';
      const api = requireAssets();
      let valid: boolean;
      try {
        valid = api.transferIds(ids, THEME_LIMITS.maxThemes, single);
      } catch (error) {
        // Native argument conversion rejects non-string identifiers.
        if (ids.every(id => typeof id === 'string')) throw error;
        throw new Error('invalid-args');
      }
      if (!valid) throw new Error('invalid-args');
      const side = request.kind === 'reserve' ? 'in' : 'out';
      const scope = stagingRoot().then(root => mkdtemp(join(root, 'flow-')));
      const current: Flow = { owner, ids: [...ids], side, timer: expire(id), scope, staged: new Map() };
      current.pending = scope.then(path => { current.release = registerThemeTransfer(deps.root, id, owner, side, path); });
      flows.set(id, current);
      try { await current.pending; }
      catch (error) { await discard(id, current); throw error; }
      finally { current.pending = undefined; }
      flow = current;
      if (request.kind === 'reserve') return null;
    }
    if (request.kind === 'discard') {
      if (request.side !== 'in' && request.side !== 'out') throw new Error('invalid-args');
      if (flow && request.side !== flow.side) throw new Error('invalid-args');
      if (flow) await discard(id, flow);
      return null;
    }
    if (!flow) throw new Error('invalid-args');
    if (flow.closing) throw new Error('invalid-args');
    const { scope, side } = flow;
    const location = async () => join(await transferFolder(await scope, side), id);
    if (request.kind === 'export') flow.pending = location().then(path => pack(id, flow.ids, path));
    else if (request.kind === 'export-file') flow.pending = location().then(async path => {
      const made = await deps.exportTheme(flow.ids[0], path);
      return made.ok ? { ok: true, bytes: (await stat(path)).size } : made;
    });
    else {
      const op = request.kind === 'status' ? 0 : request.kind === 'location' ? 1 : request.kind === 'inspect' ? 2
        : request.kind === 'apply' ? (request.confirmed === true ? 4 : 3) : -1;
      if (op < 0) throw new Error('invalid-args');
      const step = nextStep(flow, op);
      if (step === 1) {
        if (flow.applying) await flow.pending?.catch(() => undefined);
        return flow.result ?? null;
      }
      if (step === 2) return location();
      if (step === 3) return flow.preview;
      if (step === 6) return flow.result;
      if (step === 7) return flow.pending;
      if (step === 4) {
        flow.pending = location().then(path => inspect(id, flow, path)).then(preview => { flow.preview = preview; return preview; });
      } else if (step === 5 && request.kind === 'apply') {
        clearTimeout(flow.timer);
        flow.timer = expire(id);
        flow.applying = true;
        flow.pending = apply(id, flow, request);
      } else throw new Error('invalid-args');
    }
    try { return await flow.pending; }
    catch (error) {
      if (request.kind !== 'apply') await clean(id, flow);
      throw error;
    } finally {
      flow.applying = false;
      flow.pending = undefined;
    }
  };
}
