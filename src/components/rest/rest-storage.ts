// REST module persistence. The items live in Penguin's SQLite (src-tauri/src/rest_store), shared with
// the AI's REST tools; ./rest-store keeps the page's synchronous copy and writes changes through. The
// lists the page kept in app_kv before are copied in by Rust once, after a backup (rest_store::migrate).

import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { storeList, storeSave, type RestStoreKind } from "./rest-store";
import type {
  RestCollection,
  RestEnvVar,
  RestEnvironment,
  RestProject,
  RestRequestRecord,
} from "./rest-types";

const KEYS = {
  projects: "projects",
  environments: "environments",
  collections: "collections",
  requests: "requests",
  envVars: "variables",
  migrationVersion: "penguin-rest-migration-version",
} as const;

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function loadList<T>(kind: RestStoreKind): T[] {
  return storeList<T>(kind);
}

function saveList<T extends { id: string }>(kind: RestStoreKind, items: T[]): void {
  storeSave(kind, items);
}

// ---- Projects ----

export function loadProjects(): RestProject[] {
  return loadList<RestProject>(KEYS.projects);
}

export function createProject(payload: { name: string }): RestProject {
  const project: RestProject = {
    id: newId("proj"),
    name: payload.name.trim(),
    createdAt: Date.now(),
  };
  const list = loadProjects();
  list.push(project);
  saveList(KEYS.projects, list);
  return project;
}

export function renameProject(payload: { id: string; name: string }): RestProject[] {
  const list = loadProjects().map((p) =>
    p.id === payload.id ? { ...p, name: payload.name.trim() } : p,
  );
  saveList(KEYS.projects, list);
  return list;
}

export function deleteProject(payload: { id: string }): RestProject[] {
  // Cascade delete child environments / collections / requests / env vars.
  const projects = loadProjects().filter((p) => p.id !== payload.id);
  saveList(KEYS.projects, projects);
  const allEnvs = loadEnvironments();
  const deletedEnvIds = new Set(
    allEnvs.filter((e) => e.projectId === payload.id).map((e) => e.id),
  );
  const envs = allEnvs.filter((e) => e.projectId !== payload.id);
  saveList(KEYS.environments, envs);
  const allCollections = loadCollections();
  const deletedCollectionIds = new Set(
    allCollections.filter((c) => c.projectId === payload.id).map((c) => c.id),
  );
  const collections = allCollections.filter((c) => c.projectId !== payload.id);
  saveList(KEYS.collections, collections);
  const collectionIds = new Set(collections.map((c) => c.id));
  const requests = loadRequests().filter((r) => collectionIds.has(r.collectionId));
  saveList(KEYS.requests, requests);
  // Env vars scoped to the deleted envs/collections would otherwise orphan
  // forever in app_kv (only surviving scopes are ever rendered).
  const envVars = loadEnvVars().filter(
    (v) => !deletedEnvIds.has(v.scopeId) && !deletedCollectionIds.has(v.scopeId),
  );
  saveList(KEYS.envVars, envVars);
  // Their cookies go in Rust, with the collections (rest_store::delete).
  return projects;
}

// ---- Environments ----

export function loadEnvironments(): RestEnvironment[] {
  return loadList<RestEnvironment>(KEYS.environments);
}

export function createEnvironment(payload: { projectId: string; name: string }): RestEnvironment {
  const env: RestEnvironment = {
    id: newId("env"),
    projectId: payload.projectId,
    name: payload.name.trim(),
  };
  const list = loadEnvironments();
  list.push(env);
  saveList(KEYS.environments, list);
  return env;
}

export function renameEnvironment(payload: { id: string; name: string }): RestEnvironment[] {
  const list = loadEnvironments().map((e) =>
    e.id === payload.id ? { ...e, name: payload.name.trim() } : e,
  );
  saveList(KEYS.environments, list);
  return list;
}

export function deleteEnvironment(payload: { id: string }): RestEnvironment[] {
  // Detach collections from this env (set envId=null) so requests aren't lost.
  const envs = loadEnvironments().filter((e) => e.id !== payload.id);
  saveList(KEYS.environments, envs);
  const collections = loadCollections().map((c) =>
    c.envId === payload.id ? { ...c, envId: null } : c,
  );
  saveList(KEYS.collections, collections);
  // Env-scoped vars die with the env — nothing can render them again.
  const envVars = loadEnvVars().filter((v) => v.scopeId !== payload.id);
  saveList(KEYS.envVars, envVars);
  return envs;
}

// ---- Collections ----

export function loadCollections(): RestCollection[] {
  return loadList<RestCollection>(KEYS.collections);
}

export function createCollection(payload: {
  projectId: string;
  envId: string | null;
  name: string;
}): RestCollection {
  const now = Date.now();
  const collection: RestCollection = {
    id: newId("col"),
    projectId: payload.projectId,
    envId: payload.envId,
    parentId: null,
    name: payload.name.trim(),
    createdAt: now,
    updatedAt: now,
  };
  const list = loadCollections();
  list.push(collection);
  saveList(KEYS.collections, list);
  return collection;
}

export function renameCollection(payload: { id: string; name: string }): RestCollection[] {
  const list = loadCollections().map((c) =>
    c.id === payload.id ? { ...c, name: payload.name.trim(), updatedAt: Date.now() } : c,
  );
  saveList(KEYS.collections, list);
  return list;
}

export function deleteCollection(payload: { id: string }): RestCollection[] {
  const collections = loadCollections().filter((c) => c.id !== payload.id);
  saveList(KEYS.collections, collections);
  const requests = loadRequests().filter((r) => r.collectionId !== payload.id);
  saveList(KEYS.requests, requests);
  // Collection-scoped vars die with the collection; its cookie rows go in Rust (rest_store::delete).
  const envVars = loadEnvVars().filter((v) => v.scopeId !== payload.id);
  saveList(KEYS.envVars, envVars);
  return collections;
}

// ---- Requests ----

export function loadRequests(): RestRequestRecord[] {
  return loadList<RestRequestRecord>(KEYS.requests);
}

export function createRequest(payload: { collectionId: string; name: string }): RestRequestRecord {
  const now = Date.now();
  const record: RestRequestRecord = {
    id: newId("req"),
    collectionId: payload.collectionId,
    // No name yet: the page shows its path (and 未命名) until one is given.
    name: payload.name.trim(),
    method: "GET",
    url: "",
    headers: [],
    queryParams: [],
    followRedirects: true,
    createdAt: now,
    updatedAt: now,
  };
  const list = loadRequests();
  list.push(record);
  saveList(KEYS.requests, list);
  return record;
}

export function upsertRequest(record: RestRequestRecord): RestRequestRecord[] {
  const list = loadRequests();
  const idx = list.findIndex((r) => r.id === record.id);
  const stamped = { ...record, updatedAt: Date.now() };
  if (idx >= 0) list[idx] = stamped;
  else list.push(stamped);
  saveList(KEYS.requests, list);
  return list;
}

export function deleteRequest(payload: { id: string }): RestRequestRecord[] {
  const list = loadRequests().filter((r) => r.id !== payload.id);
  saveList(KEYS.requests, list);
  return list;
}

// ---- Env vars ----

export function loadEnvVars(): RestEnvVar[] {
  return loadList<RestEnvVar>(KEYS.envVars);
}

export function upsertEnvVar(envVar: RestEnvVar): RestEnvVar[] {
  const list = loadEnvVars();
  const idx = list.findIndex((v) => v.id === envVar.id);
  const stamped = { ...envVar, updatedAt: Date.now() };
  if (idx >= 0) list[idx] = stamped;
  else list.push(stamped);
  saveList(KEYS.envVars, list);
  return list;
}

export function deleteEnvVar(id: string): RestEnvVar[] {
  const list = loadEnvVars().filter((v) => v.id !== id);
  saveList(KEYS.envVars, list);
  return list;
}

// ---- Migration ----

export function getMigrationVersion(): number {
  const raw = getPersistedValue(KEYS.migrationVersion);
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function setMigrationVersion(v: number): void {
  setPersistedValue(KEYS.migrationVersion, String(v));
}

// ---- Sites (Settings › 站点与环境) ----
// A REST environment belongs to a site × environment by its name and its `site` (one without a site belongs to no
// site and stays the REST module's own). Settings reads and edits a project's plain variables there; a secret variable
// stays in the keychain and is only counted.

export type SitedRestEnvironment = RestEnvironment & { site?: string };

const sameName = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

const restSiteOf = (env: SitedRestEnvironment): string => env.site?.trim() ?? "";

/** The REST environment of one project for a site × environment, if the project has one. */
export function restEnvironmentFor(
  projectId: string,
  site: string,
  env: string,
): SitedRestEnvironment | undefined {
  return (loadEnvironments() as SitedRestEnvironment[]).find(
    (one) => one.projectId === projectId && sameName(one.name, env) && restSiteOf(one) !== "" && sameName(restSiteOf(one), site),
  );
}

export interface RestSiteVariables {
  project: RestProject;
  environment: SitedRestEnvironment | undefined;
  /** Plain variables, as stored. */
  variables: Array<{ key: string; value: string }>;
  /** Secret variables: counted, never read here. */
  secretCount: number;
  /** Their names only. */
  secretKeys: string[];
  /** Their names with the handle a page that shows the value resolves it by (Settings › 站点与环境). */
  secrets: Array<{ key: string; handleId: string | null }>;
}

/** Every REST project's variables for a site × environment, in project order. */
export function restVariablesFor(site: string, env: string): RestSiteVariables[] {
  const vars = loadEnvVars();
  return loadProjects().map((project) => {
    const environment = restEnvironmentFor(project.id, site, env);
    const own = environment ? vars.filter((v) => v.scope === "env" && v.scopeId === environment.id) : [];
    return {
      project,
      environment,
      variables: own.filter((v) => !v.isSecret).map((v) => ({ key: v.key, value: v.value ?? "" })),
      secretCount: own.filter((v) => v.isSecret).length,
      secretKeys: own.filter((v) => v.isSecret).map((v) => v.key),
      secrets: own.filter((v) => v.isSecret).map((v) => ({ key: v.key, handleId: v.secretHandleId ?? null })),
    };
  });
}

/**
 * Saves a project's plain variables for a site × environment (the environment is made when the project has none
 * there). Secret variables are left exactly as they are; a plain key that collides with a secret one is refused.
 */
export function saveRestVariables(
  projectId: string,
  site: string,
  env: string,
  next: ReadonlyArray<{ key: string; value: string }>,
): void {
  if (!loadProjects().some((p) => p.id === projectId)) throw new Error("REST project not found");
  let environment = restEnvironmentFor(projectId, site, env);
  if (!environment) {
    environment = { ...createEnvironment({ projectId, name: env }), site };
    saveList(KEYS.environments, (loadEnvironments() as SitedRestEnvironment[]).map((e) => (e.id === environment!.id ? environment! : e)));
  }
  const envId = environment.id;
  const all = loadEnvVars();
  const secrets = all.filter((v) => v.scope === "env" && v.scopeId === envId && v.isSecret);
  const cleaned = next.map((v) => ({ key: v.key.trim(), value: v.value })).filter((v) => v.key !== "");
  const keys = new Set<string>();
  for (const v of cleaned) {
    const k = v.key.toLowerCase();
    if (keys.has(k)) throw new Error(`Duplicate variable ${v.key}`);
    if (secrets.some((s) => s.key.toLowerCase() === k)) throw new Error(`${v.key} is a secret variable`);
    keys.add(k);
  }
  const plainBefore = all.filter((v) => v.scope === "env" && v.scopeId === envId && !v.isSecret);
  const now = Date.now();
  const plain: RestEnvVar[] = cleaned.map((v) => {
    const before = plainBefore.find((b) => b.key.toLowerCase() === v.key.toLowerCase());
    return before
      ? { ...before, key: v.key, value: v.value, updatedAt: before.value === v.value && before.key === v.key ? before.updatedAt : now }
      : { id: newId("var"), scope: "env", scopeId: envId, key: v.key, value: v.value, isSecret: false, secretHandleId: null, updatedAt: now };
  });
  saveList(KEYS.envVars, [...all.filter((v) => !(v.scope === "env" && v.scopeId === envId && !v.isSecret)), ...plain]);
}
