// The RPC surface the loopback service is allowed to reach.
//
// Keep these lists tight: the service is the only thing standing between a
// sandboxed panel and full Core write access. This module is dependency-free
// so tests can check the panel's action catalog against it.

export const READ_WHITELIST: ReadonlySet<string> = new Set([
  'GetVersion',
  'ListServers',
  'GetServersSummary',
  'GetSystemStats',
  'GetHistoricalServerStats',
  'GetContainersSummary',
  'ListContainers',
  'GetContainerLog',
  'ListStacks',
  'GetStacksSummary',
  'GetStack',
  'GetStackLog',
  'ListDeployments',
  'GetDeploymentsSummary',
  'GetDeployment',
  'GetDeploymentLog',
  'GetDeploymentStats',
  'ListBuilds',
  'GetBuildsSummary',
  'GetBuild',
  'GetBuildMonthlyStats',
  'ListRepos',
  'GetReposSummary',
  'GetRepo',
  'ListProcedures',
  'GetProceduresSummary',
  'GetProcedure',
  'ListActions',
  'GetActionsSummary',
  'GetAction',
  'ListUpdates',
  'GetUpdate',
]);

export const EXECUTE_WHITELIST: ReadonlySet<string> = new Set([
  'DeployStack',
  'PullStack',
  'StartStack',
  'StopStack',
  'RestartStack',
  'DestroyStack',
  // Core renamed the deployment deploy RPC to `Deploy`; `DeployDeployment`
  // does not exist.
  'Deploy',
  'PullDeployment',
  'StartDeployment',
  'StopDeployment',
  'RestartDeployment',
  'DestroyDeployment',
  'RunBuild',
  'BuildRepo',
  'CloneRepo',
  'PullRepo',
  'RunProcedure',
  'RunAction',
]);
