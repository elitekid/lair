import { checkpoints, writeIoError } from '../backend/checkpoint-native.js';

export interface PackageIo { os: number; errorName: string; call: string; path: string; dest: string }
interface PackageCheck { files: number; bytes: number; errors: string[]; fatal: boolean; io: PackageIo }
interface InstallRequest { root: string; prefix: string; binDir: string; folder: string; platform: string; pid: number }
interface InstallResult { action: 'installed' | 'verified'; binLink: string; files: number; error: string; io: PackageIo }

interface PackageNative {
  spVerifyManifest(root: string): Promise<PackageCheck>;
  spVerifyLayout(root: string, platform: string): Promise<PackageCheck>;
  spInstall(ask: InstallRequest): Promise<InstallResult>;
}

function native(): PackageNative {
  return checkpoints() as unknown as PackageNative;
}

// POSIX errno descriptions come from the same libuv table as Node's file calls.
export function ioError(io: PackageIo): NodeJS.ErrnoException {
  const error = writeIoError(io, io.call, io.path);
  if (io.dest) {
    Object.assign(error, { dest: io.dest });
    error.message += ` -> '${io.dest}'`;
  }
  return error;
}

function verdict({ files, bytes, errors, fatal, io }: PackageCheck) {
  if (fatal) throw io.call ? ioError(io) : new TypeError(errors[0]);
  if (io.call) errors[errors.length - 1] += ioError(io).message;
  return { ok: errors.length === 0, errors, files, bytes };
}

export async function verifyPackageManifest(root: string) {
  return verdict(await native().spVerifyManifest(root));
}

export async function verifyRequiredLayout(root: string, platform: string) {
  return verdict(await native().spVerifyLayout(root, platform));
}

// The addon belongs to the package being installed, so a damaged package can fail to load before its manifest is checked.
function packagedNative(): PackageNative {
  try { return native(); } catch (error) {
    throw new Error(`패키지 파일 목록 검사를 시작하지 못했습니다. 패키지를 다시 받아 풀어 주세요:\n  ${(error as Error).message.split('\n')[0]}`);
  }
}

export async function installPackage(ask: InstallRequest) {
  const { action, binLink, files, error, io } = await packagedNative().spInstall(ask);
  if (io.call && !error) throw ioError(io);
  if (error) throw new Error(error + (io.call ? ioError(io).message : ''));
  return { action, binLink, files };
}
