// Hand-written DTOs for the Komodo Core RPC surface.
//
// We deliberately do NOT depend on `komodo_client` (the server-side SDK):
// the extension only needs the shapes the whitelisted RPCs return. Field
// names match `komodo_client`'s generated types exactly, so a response
// decoded here is structurally identical to one the SDK decodes.

export type KomodoConfig = {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
};

/** Fields the panel may send to the service when saving credentials. */
export type KomodoConfigPatch = {
  baseUrl?: string;
  apiKey?: string;
  apiSecret?: string;
};

/** Stable codes for a config file that could not be loaded. */
export type ConfigErrorCode = 'config-missing' | 'config-unreadable' | 'config-invalid' | 'config-parse';

/** Mongo id envelope Komodo uses on the wire: `{ "$oid": "..." }`. */
export type MongoId = { $oid: string };

/** A Komodo resource returned by `Get*` RPCs. */
export type Resource<Config, Info> = {
  _id?: MongoId;
  name: string;
  description?: string;
  template?: boolean;
  tags?: string[];
  info?: Info;
  config?: Config;
  updated_at?: number;
};

/** A Komodo resource returned by `List*` RPCs. */
export type ResourceListItem<Info> = {
  id: string;
  type: string;
  name: string;
  template: boolean;
  tags: string[];
  info: Info;
};

/** Build / deployed version triple. */
export type Version = { major: number; minor: number; patch: number };

/** The resource an `Update` targets. */
export type ResourceTarget = { type: string; id: string };

/** One command stage's output inside an `Update`. */
// Komodo `GetUpdate` response `logs[]`
export type Log = {
  stage: string;
  command: string;
  stdout: string;
  stderr: string;
  success: boolean;
  start_ts: number;
  end_ts: number;
};

/** 1m / 5m / 15m load averages. */
export type SystemLoadAverage = { one: number; five: number; fifteen: number };

// ---- Servers ---------------------------------------------------------------

/** Komodo `ListServers` info.stats response (`MinimalSystemStats`). */
export type MinimalSystemStats = {
  cpu_perc: number;
  mem_used_gb: number;
  mem_total_gb: number;
  disk_total_gb: number;
  disk_used_gb: number;
  load_average: SystemLoadAverage;
  refresh_ts: number;
};

/** A single mounted disk in `SystemStats.disks`. */
export type SystemDiskUsage = {
  mount: string;
  file_system: string;
  used_gb: number;
  total_gb: number;
};

/** Komodo `GetSystemStats` response. */
export type SystemStats = {
  cpu_perc: number;
  load_average: SystemLoadAverage;
  mem_used_gb: number;
  mem_total_gb: number;
  disks: SystemDiskUsage[];
  refresh_ts: number;
  refresh_list_ts: number;
};

/** Komodo `ListServers` list-item info. */
export type ServerListItemInfo = {
  state: string;
  err?: string | null;
  stats?: MinimalSystemStats;
  core_count?: number;
  logical_core_count?: number;
  region: string;
  address?: string | null;
  version?: string;
};
export type ServerListItem = ResourceListItem<ServerListItemInfo>;

/** Komodo `GetServersSummary` response. */
export type ServerSummary = {
  total: number;
  healthy: number;
  warning: number;
  unhealthy: number;
  disabled: number;
};

/** Komodo `GetContainersSummary` response. */
export type ContainersSummary = {
  total: number;
  running: number;
  stopped: number;
  unhealthy: number;
  unknown: number;
};

/** One entry of `ListContainers` (and the per-server container table). */
export type ContainerListItem = {
  server_id?: string;
  server_name?: string;
  name: string;
  id?: string;
  image?: string;
  created?: number;
  state: string;
  status?: string;
  stats?: ContainerStats;
};

/** `docker stats` numbers for one container (`GetDeploymentStats`). */
export type ContainerStats = {
  name: string;
  cpu_perc: string;
  mem_perc: string;
  mem_usage: string;
  net_io?: string;
  block_io?: string;
  pids?: string;
};

/** One sample in `GetHistoricalServerStats` (unix ms timestamps). */
export type HistoricalSystemStats = {
  ts: number;
  sid: string;
  cpu_perc: number;
  load_average?: SystemLoadAverage;
  mem_used_gb: number;
  mem_total_gb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  disks?: SystemDiskUsage[];
  network_ingress_bytes?: number;
  network_egress_bytes?: number;
};

/** Komodo `GetHistoricalServerStats` response. */
export type HistoricalServerStats = {
  stats: HistoricalSystemStats[];
  next_page?: number;
};

/** Granularities Komodo accepts for `GetHistoricalServerStats`. */
export type Timelength = '5-min' | '15-min' | '1-hr' | '1-day';

// ---- Stacks ----------------------------------------------------------------

/** A service inside a deployed stack (`StackListItemInfo.services`). */
// Verified live against Core 2.3.3: items carry `service`, not `service_name`.
export type StackServiceWithUpdate = {
  service: string;
  image: string;
  latest_image?: string;
  update_available: boolean;
};

/** Komodo `ListStacks` / `GetStack` list-item info. */
export type StackListItemInfo = {
  state: string;
  status?: string;
  server_id?: string;
  server_name?: string;
  swarm_id?: string;
  swarm_name?: string;
  files_on_host?: boolean;
  linked_repo?: string;
  linked_repo_name?: string;
  git_provider?: string;
  repo?: string;
  branch?: string;
  repo_link?: string;
  services: StackServiceWithUpdate[];
  auto_update_all_services?: boolean;
  project_missing?: boolean;
  missing_files?: string[];
  deployed_hash?: string | null;
  latest_hash?: string | null;
};
export type StackListItem = ResourceListItem<StackListItemInfo>;

/** Komodo `GetStack` response. `info` is the deployed/latest state, not the list view. */
export type StackInfo = {
  missing_files?: string[];
  deployed_project_name?: string | null;
  deployed_hash?: string | null;
  deployed_message?: string | null;
  deployed_config?: string | null;
  latest_hash?: string | null;
  latest_message?: string | null;
};
export type Stack = Resource<Record<string, unknown>, StackInfo>;

/** Komodo `GetStacksSummary` response. */
export type StackSummary = {
  total: number;
  running: number;
  stopped: number;
  down: number;
  unhealthy: number;
  unknown: number;
};

// ---- Deployments -----------------------------------------------------------

/**
 * Komodo `ListDeployments` info.
 *
 * NOTE: verified against `komodo_client`'s `DeploymentListItemInfo` — there is
 * no `stack_id` field. A deployment is bound to a server (`server_id`) or a
 * swarm (`swarm_id`), and may carry an attached `build_id`.
 */
export type DeploymentListItemInfo = {
  state: string;
  status?: string;
  custom_name: string;
  image: string;
  update_available: boolean;
  server_id: string;
  server_name?: string;
  swarm_id: string;
  swarm_name?: string;
  build_id?: string;
};
export type DeploymentListItem = ResourceListItem<DeploymentListItemInfo>;

/** Komodo `GetDeployment` info. The list view lives in {@link DeploymentListItemInfo}. */
export type DeploymentInfo = {
  latest_image_digest?: unknown;
  deployed_name?: string;
};
/** Komodo `GetDeployment` response. */
export type Deployment = Resource<Record<string, unknown>, DeploymentInfo>;

/** Komodo `GetDeploymentsSummary` response. */
export type DeploymentSummary = {
  total: number;
  running: number;
  stopped: number;
  not_deployed: number;
  unhealthy: number;
  unknown: number;
};

// ---- Builds ----------------------------------------------------------------

/** Komodo `ListBuilds` info. */
export type BuildListItemInfo = {
  state: string;
  version: Version;
  last_built_at: number;
  builder_id?: string;
  git_provider?: string;
  repo: string;
  branch: string;
  repo_link: string;
  linked_repo?: string;
  linked_repo_name?: string;
  image_registry_domain?: string | null;
  built_hash?: string | null;
  latest_hash?: string | null;
};
export type BuildListItem = ResourceListItem<BuildListItemInfo>;

/** Komodo `GetBuild` info. The list view lives in {@link BuildListItemInfo}. */
export type BuildInfo = {
  last_built_at?: number;
  built_hash?: string | null;
  built_message?: string | null;
  remote_path?: string | null;
  latest_hash?: string | null;
  latest_message?: string | null;
};
/** Komodo `GetBuild` response. */
export type Build = Resource<Record<string, unknown>, BuildInfo>;

/** Komodo `GetBuildsSummary` response. */
export type BuildSummary = {
  total: number;
  ok: number;
  failed: number;
  building: number;
  unknown: number;
};

// ---- Procedures ------------------------------------------------------------

/** Komodo `ListProcedures` info. */
export type ProcedureListItemInfo = {
  state: string;
  stages?: number;
  last_run_at?: number;
  next_scheduled_run?: number;
  schedule_error?: string;
};
export type ProcedureListItem = ResourceListItem<ProcedureListItemInfo>;

/**
 * Komodo `GetProcedure` response. Core stores no info on the procedure
 * document; run state comes from `ListProcedures`.
 */
export type Procedure = Resource<Record<string, unknown>, null>;

/** Komodo `GetProceduresSummary` response. */
export type ProcedureSummary = {
  total: number;
  ok: number;
  running: number;
  failed: number;
  unknown: number;
};

// ---- Repos -----------------------------------------------------------------

/** Komodo `ListRepos` info. */
export type RepoListItemInfo = {
  server_id: string;
  server_name?: string;
  builder_id: string;
  last_pulled_at: number;
  last_built_at: number;
  git_provider: string;
  repo: string;
  branch: string;
  repo_link: string;
  state: string;
  cloned_hash?: string | null;
  cloned_message?: string | null;
  built_hash?: string | null;
  latest_hash?: string | null;
};
export type RepoListItem = ResourceListItem<RepoListItemInfo>;

/** Komodo `GetRepo` info. The list view lives in {@link RepoListItemInfo}. */
export type RepoInfo = {
  last_pulled_at?: number;
  last_built_at?: number;
  built_hash?: string | null;
  built_message?: string | null;
  latest_hash?: string | null;
  latest_message?: string | null;
};
/** Komodo `GetRepo` response. */
export type Repo = Resource<Record<string, unknown>, RepoInfo>;

/** Komodo `GetReposSummary` response. */
export type RepoSummary = {
  total: number;
  ok: number;
  cloning: number;
  pulling: number;
  building: number;
  failed: number;
  unknown: number;
};

// ---- Actions ---------------------------------------------------------------

/** Komodo `ListActions` info. */
export type ActionListItemInfo = {
  state: string;
  last_run_at?: number;
  next_scheduled_run?: number;
  schedule_error?: string;
};
export type ActionListItem = ResourceListItem<ActionListItemInfo>;

/**
 * Komodo `GetAction` response. Core stores no info on the action document;
 * run state comes from `ListActions`.
 */
export type Action = Resource<Record<string, unknown>, Record<string, never>>;

/** Komodo `GetActionsSummary` response. */
export type ActionSummary = {
  total: number;
  ok: number;
  running: number;
  failed: number;
  unknown: number;
};

// ---- Build stats -----------------------------------------------------------

/** One day in `GetBuildMonthlyStats`. */
export type BuildStatsDay = {
  time: number;
  count: number;
  ts: number;
};

/** Komodo `GetBuildMonthlyStats` response. `total_time` and `days[].time` are hours. */
export type BuildMonthlyStats = {
  total_time: number;
  total_count: number;
  days: BuildStatsDay[];
};

// ---- Updates ---------------------------------------------------------------

/** Komodo update status. */
export type UpdateStatus = 'Queued' | 'InProgress' | 'Complete';

/** Komodo `GetUpdate` response. */
export type Update = {
  _id?: MongoId | string;
  operation: string;
  status: UpdateStatus;
  success: boolean;
  start_ts: number;
  end_ts?: number;
  logs: Log[];
  target?: ResourceTarget;
  version?: Version;
};

/** Komodo `ListUpdates` list item. */
export type UpdateListItem = {
  id: string;
  operation: string;
  start_ts: number;
  success: boolean;
  username?: string;
  operator?: string;
  target?: { type: string; id: string };
  status: UpdateStatus;
  version?: Version;
};

/** Komodo `ListUpdates` response. */
export type ListUpdatesResponse = {
  updates: UpdateListItem[];
  next_page?: number;
};

// ---- Service wire types ----------------------------------------------------

/** Which Komodo RPC bucket a request targets. */
export type RpcBucket = 'read' | 'execute';

/** `POST /rpc` request body. */
export type RpcRequest = {
  bucket: RpcBucket;
  name: string;
  params?: Record<string, unknown>;
};

/** `POST /rpc` response body. */
export type RpcResponse = {
  data: unknown;
  truncated?: boolean;
};

/** `GET /status` response body. */
export type ServiceStatus = {
  configured: boolean;
  baseUrl?: string;
  coreVersion?: string;
  error?: string;
  /** Set when the service could not load its config file. */
  code?: ConfigErrorCode;
  /** Path the service reads its config from (honours the env override). */
  configPath?: string;
};

// ---- Project detection -----------------------------------------------------

/** One git remote as the service reports it (unparsed). */
export type ProjectRemote = {
  name: string;
  url: string;
};

/**
 * What the service could learn about the project directory. `isGit` is false
 * when the directory is not a git working tree or git is unavailable; matching
 * then falls back to the folder name. `commonDir` is shared by every worktree of
 * the same repository, so it is the stable key for project pins.
 */
export type ProjectDetection = {
  directory: string;
  isGit: boolean;
  root?: string;
  commonDir?: string;
  branch?: string | null;
  remotes: ProjectRemote[];
};

/** `POST /project` request body. */
export type ProjectRequest = {
  directory: string;
};
