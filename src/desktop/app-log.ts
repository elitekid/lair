import { logStream } from '../backend/app-log';

export function backendLogStream(output: NodeJS.WritableStream) {
  return logStream('backend', undefined, text => output.write(text));
}
