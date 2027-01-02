// The model list, download and server the app manages itself through the pruv-localmodel helper.
// See src/backend/requests/local-server.ts for handling.

export type LocalServerRequest =
  /** Read the models this computer can run, which of them are downloaded, what is being downloaded or started and which one is on. Returns LocalServerState. */
  | { kind: 'local-server-state' }
  /**
   * Change the app's own local models. install downloads a model (several GB) in the background, start turns a downloaded model on and registers it as a Codex local account, stop cancels what is in progress or turns the server off.
   * remove deletes the downloaded files of a model. add records a GGUF file of a public huggingface.co repository (repository is owner/name, file is the file name) as a new model without downloading it.
   * model is an id from local-server-state and is required for install, start and remove. Returns LocalServerState at once; read the state again to see progress.
   */
  | { kind: 'local-server-run'; action: LocalServerAction; model?: string; repository?: string; file?: string };

export type LocalServerAction = 'install' | 'start' | 'stop' | 'remove' | 'add';

/** Which model to pick on this computer, as the helper reports it. */
export type LocalModelStatus = 'recommended' | 'fits' | 'untested' | 'not_enough_memory' | 'memory_unknown';

export interface LocalServerModel {
  id: string;
  name: string;
  /** Size of the download. */
  bytes: number;
  licence: string;
  /** Memory of the smallest computer the model is meant for. */
  memoryGb: number;
  status: LocalModelStatus;
  /** False for a downloaded model that a newer list dropped: it still runs and cannot be downloaded again. */
  listed: boolean;
  installed: boolean;
  /** The owner/name on huggingface.co of a model the user added. Absent for models of the app's list. */
  repository?: string;
}

export interface LocalServerState {
  /** False when this build ships no helper or the computer is not supported. */
  available: boolean;
  models: LocalServerModel[];
  /** What is in progress. model is the file name for add. done and total are bytes of the file being downloaded. */
  busy?: { action: Exclude<LocalServerAction, 'stop'>; model: string; done?: number; total?: number };
  /** The model that is on, and the account that reaches it. */
  running?: { model: string; account: string };
  /** The last failure, as the helper's error code. */
  error?: { code: string; model: string };
}
