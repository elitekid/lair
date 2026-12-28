import { processes } from '../process-native';

let policy: ReturnType<typeof readPolicy> | undefined;

function readPolicy() {
  const plan = processes().resourcePolicy();
  const [sample, hardware, appleRetry, nvidiaRetry, disks, grace, killWait] = plan;
  return { sample, hardware, appleRetry, nvidiaRetry, disks, grace, killWait, history: plan.slice(7, 11), escalate: plan.slice(11) };
}

export function resourcePolicy() {
  return policy ??= readPolicy();
}
