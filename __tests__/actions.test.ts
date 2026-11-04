import { describe, expect, it } from 'bun:test';
import {
  DEPLOYMENT_ACTIONS,
  REPO_ACTIONS,
  RUN_ACTION,
  RUN_BUILD,
  RUN_PROCEDURE,
  STACK_ACTIONS,
  type ActionSpec,
} from '../lib/actions.ts';
import { EXECUTE_WHITELIST, READ_WHITELIST } from '../lib/rpc.ts';

const allActions: ActionSpec[] = [
  ...STACK_ACTIONS,
  ...DEPLOYMENT_ACTIONS,
  ...REPO_ACTIONS,
  RUN_BUILD,
  RUN_PROCEDURE,
  RUN_ACTION,
];

describe('panel actions', () => {
  it('every action the panel offers is on the execute whitelist', () => {
    for (const action of allActions) {
      expect(EXECUTE_WHITELIST.has(action.rpc)).toBe(true);
    }
  });

  it('uses Core’s Deploy RPC, not the non-existent DeployDeployment', () => {
    expect(allActions.some((action) => action.rpc === 'Deploy')).toBe(true);
    expect(EXECUTE_WHITELIST.has('Deploy')).toBe(true);
    expect(EXECUTE_WHITELIST.has('DeployDeployment')).toBe(false);
    expect(allActions.some((action) => action.rpc === 'DeployDeployment')).toBe(false);
  });

  it('destroys require a typed confirmation', () => {
    for (const action of allActions.filter((entry) => entry.rpc.startsWith('Destroy'))) {
      expect(action.requireText).toBe(true);
      expect(action.variant).toBe('destructive');
    }
  });
});

describe('service whitelists', () => {
  it('exposes no write-bucket RPCs', () => {
    for (const name of ['UpdateStack', 'DeleteStack', 'CreateStack', 'UpdateServer', 'CreateApiKey']) {
      expect(READ_WHITELIST.has(name)).toBe(false);
      expect(EXECUTE_WHITELIST.has(name)).toBe(false);
    }
  });

  it('allows DestroyStack and DestroyDeployment as the only removals', () => {
    const removals = [...EXECUTE_WHITELIST].filter((name) => /^(Destroy|Delete|Remove)/.test(name));
    expect(removals.sort()).toEqual(['DestroyDeployment', 'DestroyStack']);
  });
});
