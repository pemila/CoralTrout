/**
 * 项目侧的存储契约（与 src/storage/schema.sql 一一对应）。
 *
 * 关系：租户 → 项目 → 环境 → 连接；业务域定义版本独立存在，
 * 由项目绑定引用；发布把当时的全部绑定冻结成一个不可变快照。
 *
 * 设计约束：
 * - 域定义不含真实凭据与目标地址，只有连接槽位；
 * - 目标地址、凭据引用、身份映射属于 ExternalConnection，按项目与环境隔离；
 * - ProjectRelease 只追加，不原地修改；激活通过条件更新完成。
 */

export type IsoTime = string;

export type ProjectStatus = "active" | "archived";
export type EnvironmentKind = "test" | "prod";
export type ProjectRole = "owner" | "admin" | "member" | "viewer";

export interface Project {
  id: string;
  tenantId: string;
  name: string;
  status: ProjectStatus;
  createdAt: IsoTime;
}

export interface ProjectMember {
  projectId: string;
  userId: string;
  role: ProjectRole;
  createdAt: IsoTime;
}

export interface Environment {
  id: string;
  projectId: string;
  name: string;
  kind: EnvironmentKind;
}

/** 外部业务项目的连接：目标地址与凭据只存在这里，不进域定义。 */
export interface ExternalConnection {
  id: string;
  projectId: string;
  environmentId: string;
  externalProject: string;
  endpoint: string;
  protocol: "http-json";
  identityMode: "user_passthrough" | "shared_credential" | "none";
  credentialRef: string | null;
  credentialVersion: number;
  /** 每次改动连接参数都递增，旧审批与旧发布据此失效 */
  version: number;
  createdAt: IsoTime;
}

/** 已保存的域定义版本（内容不可变，同 domain_id + version 只能有一份）。 */
export interface DomainPackageVersion {
  id: string;
  domainId: string;
  version: string;
  contentHash: string;
  payload: Record<string, unknown>;
  createdAt: IsoTime;
}

/** 项目在某个环境下对某个域版本的启用配置。 */
export interface ProjectDomainBinding {
  id: string;
  projectId: string;
  environmentId: string;
  domainPackageId: string;
  connectionId: string;
  policy: Record<string, unknown>;
  enabled: boolean;
  version: number;
  updatedAt: IsoTime;
}

/** 发布时冻结的单个绑定。执行语义相关的内容全部进快照，不能只存工具名。 */
export interface ReleaseBinding {
  bindingId: string;
  domainPackageId: string;
  domainId: string;
  domainVersion: string;
  packageHash: string;
  connectionId: string;
  connectionVersion: number;
  policy: Record<string, unknown>;
  tools: string[];
}

/** 发布快照：固定当时的全部绑定、目录哈希与连接版本。只追加。 */
export interface ProjectRelease {
  id: string;
  projectId: string;
  environmentId: string;
  seq: number;
  snapshot: {
    bindings: ReleaseBinding[];
    connectionVersions: Record<string, number>;
  };
  catalogHash: string;
  parentId: string | null;
  publisher: string;
  active: boolean;
  createdAt: IsoTime;
}

/** 运行时只从这里取配置：草稿与未启用的绑定不进入 Agent 可见目录。 */
export interface ResolvedRelease {
  projectId: string;
  environmentId: string;
  releaseId: string;
  catalogHash: string;
}
