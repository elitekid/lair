// Generated tables for helpers that run after app replacement. native/build.mjs compares all input combinations
// against native/assets/decisions.pruv. The first argument is the highest bit.
export const helperLimit = {"handover":25,"managed":200,"grace":20,"failExit":60,"rollback":30,"reason":300,"display":200,"startTolerance":2,"claim":10,"move":5,"claimTries":3,"lockRounds":2,"interval":200,"write":3};
export const helperStage = {"healthy":1,"held":6,"failed":10,"rolled-back":18,"helper-started":32,"swapped":64,"launched":128};
const helperHandoff = '0010';
const helperMismatch = '0010';
const helperMissing = '11111111111111111111111111111110';
const helperClaim = '0001';
const helperReopen = '1000';
const helperRecover = '0001';
const helperResume = '01111111111111110000000000000000';
const helperExchange = '0000000001000000';
const helperSwapped = '1000';
const helperPark = '0010';
const helperStale = '0010';
const helperPrevious = '0010';
const helperBackExchange = '00000100';
const helperBackSwap = '00000010000000000000000000000000';
const helperStranded = '0010';
const helperPutBack = '0100';
const helperClear = '01000000';
const helperRestore = '1000';
const helperSaved = '1110';
const helperMissingData = '0000000000000100';
const helperDataSkip = '11111110';
const helperNewer = '00000001';
const helperCarry = '00000010';
const helperSandbox = '0100';
const helperAside = '0010';
const helperReady = '0111';
const helperRetryLaunch = '0000000010000000';
const helperHealth = '1111111111111110';
const helperWatch = '05443333222222221111111111111111';
const helperObserve = '2011';
const helperTimeout = '2100';
const helperVersion = '0111';
const helperWriteStage = '1110';
const helperCleanup = '0001';
const helperCleanZip = '0001';
const helperUninstall = '1111111011111111';
const helperPublisher = '1110';
const helperKey = '01111111111111111111111111111111';
const helperPart = '01111111';
const helperDigest = '11101111';
const helperFolder = '11111101';
const helperFiles = '1110';
const helperFileHash = '1110';
const helperBridge = '0010';
const helperHost = '0001';
const helperProcess = '00000111';
const helperOwner = '1011';
const registrationExec = '00000001';
const registrationBoundary = '0111';
const registrationAuto = '0001';
const registrationValue = '0001';
const registrationType = '1000';
const registrationEntry = '0001';
const registrationOwn = '0001';
const registrationIcon = '0001';
const registrationBackup = '0001';
const registrationStart = '0211';
const registrationChange = '1102';
const registrationRecord = '11111110';
const helperManifest = '1110';
const helperFinish = '03221111';
const helperClaimInvalid = '1111111111111110';
const helperClaimOwner = '00121111';
const helperMoveStop = '1101';
const helperWaitOwner = '0001';
const helperWaitPid = '0001';
const helperProceed = '3304222211111111';
const helperStaged = '0100';
const helperParkExchanged = '00010000';
const helperBridgePath = '0000000111111111';
const helperLauncher = '0001';
const registrationItem = '1110';
const helperParkAfter = '00000100';
const helperSandboxTarget = '0211';
const helperCopy = '2100';
export const registrationChars = '00000000053664000000000000000000601612666660000000000000000660660000000000000000000000000000100010000000000000000000000000006060';

const conditions = {
  helperHandoff, helperMismatch, helperMissing, helperClaim, helperReopen,
  helperRecover, helperResume, helperExchange, helperSwapped, helperPark,
  helperStale, helperPrevious, helperBackExchange, helperBackSwap, helperStranded,
  helperPutBack, helperClear, helperRestore, helperSaved, helperMissingData,
  helperDataSkip, helperNewer, helperCarry, helperSandbox, helperAside,
  helperReady, helperRetryLaunch, helperHealth, helperVersion, helperWriteStage,
  helperCleanup, helperCleanZip, helperUninstall, helperPublisher, helperKey,
  helperPart, helperDigest, helperFolder, helperFiles, helperFileHash,
  helperBridge, helperHost, helperProcess, helperOwner, registrationExec,
  registrationBoundary, registrationAuto, registrationValue, registrationType, registrationEntry,
  registrationOwn, registrationIcon, registrationBackup, registrationRecord, helperManifest,
  helperClaimInvalid, helperMoveStop, helperWaitOwner, helperWaitPid, helperStaged,
  helperParkExchanged, helperBridgePath, helperLauncher, registrationItem, helperParkAfter,
};
const actions = {
  helperWatch, helperObserve, helperTimeout, registrationStart, registrationChange,
  helperFinish, helperClaimOwner, helperProceed, helperSandboxTarget, helperCopy,
};

// Stop evaluating facts once the outcome is determined. Reject tables that cannot be expressed this way.
// Generated scripts run independently of the tables, app and native modules.
function split(table: string): [boolean, string, string] {
  const mid = table.length / 2;
  const no = table.slice(0, mid);
  const yes = table.slice(mid);
  if (table === table[0].repeat(table.length)) throw new Error('Constant helper decision');
  if (yes === yes[0].repeat(mid)) return [true, yes[0], no];
  if (no === no[0].repeat(mid)) return [false, no[0], yes];
  throw new Error('Nonlinear helper decision');
}

function syntax(language: 'js' | 'sh' | 'ps') {
  const shell = language === 'sh';
  const powershell = language === 'ps';
  const wrap = (text: string) => shell ? `{ ${text}; }` : `(${text})`;
  function test(fact: string, positive: boolean) {
    const value = shell ? fact : wrap(fact);
    if (positive) return value;
    return (powershell ? '-not ' : '! ') + value;
  }

  function when(key: keyof typeof conditions, ...facts: string[]): string {
    const table = conditions[key];
    if (table.length !== 2 ** facts.length) throw new Error(key);
    function emit(row: string, i: number): string {
      const [positive, action, rest] = split(row);
      const accept = action === '1';
      const left = test(facts[i], positive === accept);
      if (rest.length === 1) return left;
      const join = accept ? (powershell ? ' -or ' : ' || ') : (powershell ? ' -and ' : ' && ');
      return left + join + wrap(emit(rest, i + 1));
    }
    return emit(table, 0);
  }

  // Read each fact once. Attach caller-supplied OS actions by result number.
  function choose(key: keyof typeof actions, facts: string[], effects: string[]): string {
    let row: string = actions[key];
    if (row.length !== 2 ** facts.length) throw new Error(key);
    const lines: string[] = [];
    for (const fact of facts) {
      const [positive, action, rest] = split(row);
      const condition = test(fact, positive);
      const body = effects[Number(action)];
      if (body === undefined) throw new Error(key);
      if (shell) lines.push(`${lines.length ? 'elif' : 'if'} ${condition}; then\n  ${body || ':'}`);
      else lines.push(`if (${condition}) { ${body} }`);
      row = rest;
    }
    const fallback = effects[Number(row)];
    if (fallback === undefined) throw new Error(key);
    if (shell) return lines.join('\n') + (fallback ? '\nelse\n  ' + fallback : '') + '\nfi';
    return lines.join(powershell ? ' else' : ' else ') + (fallback ? ' else { ' + fallback + ' }' : '');
  }
  return { when, choose };
}

export const js = syntax('js');
export const sh = syntax('sh');
export const ps = syntax('ps');

function stages(bit: number) {
  return Object.entries(helperStage).filter(([, value]) => value & bit).map(([name]) => name);
}

// Insert stage names per Pruv operation. Only the Windows terminal stage list ignores case.
export const stage = {
  done: stages(1)[0], terminal: stages(2), hold: stages(4)[0], failed: stages(8)[0],
  rollback: stages(16)[0], defer: stages(32)[0], swapped: stages(64)[0], watch: stages(128)[0],
};
