import { workflowHolder } from "../../src";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { machine, MINUTE, ORGANIZATION, OWN, pool, START } from "./machine-runs-setup";

/**
 * A launch the bound contract started before 8.0.0, as 7.2.0 wrote it, with its machine running: `handles` are the
 * connector's `getBound` and `removeBound` as the launcher names them.
 */
export const legacyLaunch = (handles: { readonly getBound: string; readonly removeBound: string }) => ({
  workflow: "reports",
  resource: "machines",
  step: "render",
  receipt: { organization: ORGANIZATION, pool, getBound: handles.getBound, removeBound: handles.removeBound },
  assignment: {
    mount: "computeDigitalOcean",
    module: "reports/workflows",
    machine: { ...machine, command: [...machine.command], filesystems: [] },
    identity: "legacy",
    platformVersion: PLATFORM_VERSION,
  },
  worker: `${pool}/reports-legacy`,
  connection: OWN,
  holder: workflowHolder("reports"),
  state: "running" as const,
  startedAt: START,
  deadline: START + 10 * MINUTE,
});
