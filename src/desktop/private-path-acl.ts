// Shared checks for data and private directories, sockets and door records used by lair-command-door.ts and the Chrome extension socket (browser/chrome/server.ts).
// - On Unix privatePathFault checks type, mode bits and owner UID.
// - Windows uses locale-independent SIDs. PowerShell reports directory and file ACLs as SID lines for the pure judgeAclReport function.
//   Pass paths only through environment variables to avoid script interpolation.
// Both checks are decided in native/processes/desktop_life.pruv.
import { processes } from '../backend/process-native';
import { lifeError, type LifeNative } from '../backend/process-native-life';
import { runPowerShell } from './cli-install';

const life = (): LifeNative => processes() as unknown as LifeNative;

/** lstat reports symlinks as a distinct type, so they fail every kind check. */
export type PrivatePathKind = 'data' | 'folder' | 'socket' | 'record';
export type PrivatePathFault = 'kind' | 'mode' | 'owner';

/**
 * Unix private path checks return null or the first fault in type, mode, owner order.
 * Require current ownership, folder directory 0700, socket 0600, regular record file 0600 and data directory without group or other write bits (0o022).
 */
export function privatePathFault(path: string, kind: PrivatePathKind): PrivatePathFault | null {
  const checked = life().lifePrivatePathFault(path, kind);
  if (checked.call) throw lifeError(checked);
  return checked.fault === '' ? null : checked.fault as PrivatePathFault;
}

// ---- Windows: ACL ----

const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
/**
 * FileSystemRights modification bits for other Allow principals include write 0x2, append/create subdirectory 0x4, write extended attributes 0x10, delete child 0x40,
 * write attributes 0x100, delete 0x10000, change permissions (WDAC) 0x40000, ownership (WO) 0x80000, GenericAll 0x10000000 and GenericWrite 0x40000000.
 * Data directories reject only these bits, allowing inherited profile read/execute access such as the Codex Windows sandbox group.
 */
export const ACL_MODIFY_MASK = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;
/**
 * Strict checks for private directories and door records add read data 0x1, read extended attributes 0x8 and GenericRead 0x80000000 to modification bits.
 * Both checks permit entries limited to ReadPermissions, ReadAttributes, ExecuteFile (traverse) and Synchronize.
 */
export const ACL_UNSAFE_MASK = ACL_MODIFY_MASK | 0x1 | 0x8 | 0x80000000;

export type AclVerdict = 'ok' | 'unsafe' | 'unknown' | 'reparse';

/**
 * Single-space fields use USER <sid>, OWNER <sid>, ACE <sid> <Allow|Deny> <integer FileSystemRights> <inherit-only 1|0>, REPARSE or END.
 * Unresolved SIDs appear as ?.
 */
const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$path = $env:LAIR_ACL_PATH',
  '$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$item = Get-Item -LiteralPath $path -Force',
  "if ($env:LAIR_ACL_LINK -eq '1' -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Write-Output 'REPARSE' }",
  '$acl = Get-Acl -LiteralPath $path',
  "Write-Output ('USER ' + $me)",
  "try { Write-Output ('OWNER ' + $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) } catch { Write-Output 'OWNER ?' }",
  'foreach ($rule in $acl.Access) {',
  "  try { $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $sid = '?' }",
  '  $only = 0',
  '  if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { $only = 1 }',
  "  Write-Output ('ACE ' + $sid + ' ' + $rule.AccessControlType + ' ' + [int]$rule.FileSystemRights + ' ' + $only)",
  '}',
  "Write-Output 'END'",
].join('\n');

/**
 * For private directories other than reparse points, break inheritance without copying inherited entries. Grant inheritable FullControl only to the current user,
 * SYSTEM and Administrators for files and subdirectories. Update only the DACL, preserving ownership. Exceptions produce failed.
 * Prepend to ACL_SCRIPT to lock then read in one PowerShell invocation. Skip locking reparse points so the read reports REPARSE.
 */
const LOCK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$lockItem = Get-Item -LiteralPath $env:LAIR_ACL_PATH -Force',
  'if (-not ($lockItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {',
  '  $lockAcl = New-Object System.Security.AccessControl.DirectorySecurity',
  '  $lockAcl.SetAccessRuleProtection($true, $false)',
  `  foreach ($lockSid in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, '${SID_SYSTEM}', '${SID_ADMINISTRATORS}')) {`,
  "    $lockAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($lockSid)), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))",
  '  }',
  '  $lockItem.SetAccessControl($lockAcl)',
  '}',
].join('\n');

/**
 * Pure ACL report check allowing the current user, SYSTEM (S-1-5-18), Administrators (S-1-5-32-544) and inherit-only CREATOR OWNER (S-1-3-0).
 * Return unsafe for any other Allow entry matching ACL_MODIFY_MASK or ACL_UNSAFE_MASK as selected, or owners outside the current user and Administrators.
 * Ignore Deny entries because they grant nothing. Report reparse for reparse points. Malformed lines, unresolved Allow SIDs or empty output yield unknown unless unsafe.
 */
export function judgeAclReport(output: string, mask: number): AclVerdict {
  return life().lifeJudgeAclReport(output, mask >>> 0) as AclVerdict;
}

/** Read one file or directory ACL via PowerShell. lock applies LOCK_SCRIPT first. rejectLink also rejects symlinks and junctions. Return failed on read errors. */
export async function readAclVerdict(path: string, rejectLink: boolean, mask: number, lock: boolean): Promise<AclVerdict | 'failed'> {
  const script = lock ? `${LOCK_SCRIPT}\n${ACL_SCRIPT}` : ACL_SCRIPT;
  try { return judgeAclReport(await runPowerShell(script, { LAIR_ACL_PATH: path, LAIR_ACL_LINK: rejectLink ? '1' : '0' }), mask); } catch { return 'failed'; }
}
