// The operations the panel offers, with the confirmation copy for each one.
//
// Kept out of `panel/main.ts` so a unit test can assert that every RPC here is
// present in the service's execute whitelist. A mismatch would otherwise only
// surface when a user pressed the button.

import type { PinKind } from './pins.ts';

export type ActionSpec = {
  rpc: string;
  label: string;
  consequence: string;
  variant?: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive';
  /** Irreversible: confirm with the resource name typed in. */
  requireText?: boolean;
};

export const STACK_ACTIONS: readonly ActionSpec[] = [
  {
    rpc: 'DeployStack',
    label: 'Redeploy',
    consequence: 'Komodo deploys the stack from its saved configuration. Services may restart.',
  },
  {
    rpc: 'PullStack',
    label: 'Pull',
    consequence:
      'Komodo pulls the latest images for the stack. Running containers keep their current images until you redeploy.',
  },
  {
    rpc: 'StopStack',
    label: 'Stop',
    consequence: 'Every service in this stack stops. Containers stay in place.',
    variant: 'destructive',
  },
  {
    rpc: 'StartStack',
    label: 'Start',
    consequence: 'Stopped services in this stack start again.',
  },
  {
    rpc: 'RestartStack',
    label: 'Restart',
    consequence: 'Komodo stops and starts every service in this stack. Brief downtime is expected.',
  },
  {
    rpc: 'DestroyStack',
    label: 'Destroy',
    consequence:
      'Komodo runs `docker compose down` against this stack. Its containers and networks are removed; named volumes are kept.',
    variant: 'destructive',
    requireText: true,
  },
];

export const DEPLOYMENT_ACTIONS: readonly ActionSpec[] = [
  {
    rpc: 'Deploy',
    label: 'Deploy',
    consequence: 'Komodo (re)creates the deployment container from its saved configuration.',
  },
  {
    rpc: 'PullDeployment',
    label: 'Pull',
    consequence:
      'Komodo pulls the latest image for the deployment. The container keeps running the current image until you deploy.',
  },
  {
    rpc: 'StopDeployment',
    label: 'Stop',
    consequence: 'The deployment container stops.',
    variant: 'destructive',
  },
  {
    rpc: 'StartDeployment',
    label: 'Start',
    consequence: 'The deployment container starts again.',
  },
  {
    rpc: 'RestartDeployment',
    label: 'Restart',
    consequence: 'Komodo restarts the deployment container. Brief downtime is expected.',
  },
  {
    rpc: 'DestroyDeployment',
    label: 'Destroy',
    consequence:
      'Komodo removes the deployment container. Named volumes and the deployment definition are kept.',
    variant: 'destructive',
    requireText: true,
  },
];

export const REPO_ACTIONS: readonly ActionSpec[] = [
  {
    rpc: 'BuildRepo',
    label: 'Build',
    consequence: 'Komodo clones the repo on its builder and runs the configured image build.',
  },
  {
    rpc: 'CloneRepo',
    label: 'Clone',
    consequence: 'Komodo clones the repo to its configured server, replacing the working copy.',
  },
  {
    rpc: 'PullRepo',
    label: 'Pull',
    consequence: 'Komodo pulls the latest commits into the repo working copy.',
  },
];

export const RUN_BUILD: ActionSpec = {
  rpc: 'RunBuild',
  label: 'Run build',
  consequence: 'Komodo builds the configured repository and image. It can take several minutes.',
};

export const RUN_PROCEDURE: ActionSpec = {
  rpc: 'RunProcedure',
  label: 'Run procedure',
  consequence: 'Komodo runs every stage of the procedure in order.',
};

export const RUN_ACTION: ActionSpec = {
  rpc: 'RunAction',
  label: 'Run action',
  consequence: 'Komodo runs the action with its configured arguments.',
};

// ---- Project view ----------------------------------------------------------

/**
 * Forward-only actions offered inline in the Work Status section. Stop,
 * Destroy and Clone stay in the resource's own tab: the section is a glance,
 * not a control room.
 */
export const PROJECT_ACTIONS: Record<PinKind, readonly ActionSpec[]> = {
  stacks: STACK_ACTIONS.filter((action) => action.rpc === 'DeployStack' || action.rpc === 'PullStack'),
  builds: [RUN_BUILD],
  repos: REPO_ACTIONS.filter((action) => action.rpc === 'BuildRepo' || action.rpc === 'PullRepo'),
  deployments: DEPLOYMENT_ACTIONS.filter(
    (action) => action.rpc === 'Deploy' || action.rpc === 'PullDeployment' || action.rpc === 'RestartDeployment',
  ),
};

const PARAM_KEY: Record<PinKind, string> = {
  stacks: 'stack',
  builds: 'build',
  repos: 'repo',
  deployments: 'deployment',
};

/** RPC params for a pinned resource kind. Core names the id field per kind. */
export const actionParamsFor = (kind: PinKind, id: string): Record<string, unknown> => ({
  [PARAM_KEY[kind]]: id,
});
