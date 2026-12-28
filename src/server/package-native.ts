import { checkpoints, writeIoError } from '../backend/checkpoint-native.js';

interface PackageIo { os: number; errorName: string; call: string; path: string; dest: string }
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
function ioError(io: PackageIo): NodeJS.ErrnoException {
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

export async function installPackage(ask: InstallRequest) {
  const { action, binLink, files, error, io } = await native().spInstall(ask);
  if (io.call && !error) throw ioError(io);
  if (error) throw new Error(error + (io.call ? ioError(io).message : ''));
  return { action, binLink, files };
}
