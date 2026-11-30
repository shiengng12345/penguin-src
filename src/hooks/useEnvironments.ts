import { useCallback, useMemo } from "react";
import { useAppStore } from "@/lib/store";
import { useActiveTab } from "@/lib/store";
import { hydratePersistedValues } from "@/lib/app-persistence";
import {
  loadEnvironmentSnapshot,
  persistEnvironmentSnapshot,
} from "@/lib/environment-persistence";
import type { Environment, ProtocolTab } from "@/lib/store";

(function hydrateAll() {
  if (typeof window === "undefined") return;
  void hydratePersistedValues().then(() => {
    const protocols: ProtocolTab[] = ["grpc-web", "grpc", "sdk", "rest"];
    for (const p of protocols) {
      const { environments, activeEnvId } = loadEnvironmentSnapshot(p);
      if (environments.length > 0 || activeEnvId) {
        useAppStore.setState((s) => {
          const next = { ...s };
          if (p === "grpc-web") {
            next.grpcWebEnvironments = environments;
            next.grpcWebActiveEnvId = activeEnvId;
          } else if (p === "grpc") {
            next.grpcEnvironments = environments;
            next.grpcActiveEnvId = activeEnvId;
          } else if (p === "sdk") {
            next.sdkEnvironments = environments;
            next.sdkActiveEnvId = activeEnvId;
          } else {
            next.restEnvironments = environments;
            next.restActiveEnvId = activeEnvId;
          }
          return next;
        });
      }
    }

    // Nothing is pre-filled: environments, sites and the Jenkins address come only from what the user adds.
    useAppStore.setState((s) => ({ ...s, configSynced: true }));
    // This window applies the AI settings changes the owner approves (src-tauri ai_bridge/tools/settings.rs).
    void import("@/workbench/settings/aiSettingsApply").then((m) => m.startAiSettingsApply()).catch(() => undefined);
  });
})();

export function useEnvironments(): {
  environments: Environment[];
  activeEnvId: string | null;
  activeEnv: Environment | null;
  setActiveEnvId: (id: string | null) => void;
  addEnvironment: (env: Environment) => void;
  updateEnvironment: (id: string, patch: Partial<Environment>) => void;
  deleteEnvironment: (id: string) => void;
  protocol: ProtocolTab;
} {
  const tab = useActiveTab();
  const protocol = tab?.protocolTab ?? "grpc-web";

  // One hook call each, whatever the protocol (hooks never sit in branches).
  const environments = useAppStore((s) =>
    protocol === "grpc-web"
      ? s.grpcWebEnvironments
      : protocol === "grpc"
        ? s.grpcEnvironments
        : protocol === "sdk"
          ? s.sdkEnvironments
          : s.restEnvironments
  );

  const activeEnvId = useAppStore((s) =>
    protocol === "grpc-web"
      ? s.grpcWebActiveEnvId
      : protocol === "grpc"
        ? s.grpcActiveEnvId
        : protocol === "sdk"
          ? s.sdkActiveEnvId
          : s.restActiveEnvId
  );

  const activeEnv = useMemo(
    () => environments.find((e) => e.id === activeEnvId) ?? null,
    [environments, activeEnvId]
  );

  const setActiveEnvId = useCallback(
    (id: string | null) => {
      const state = useAppStore.getState();
      const p = protocol;
      if (p === "grpc-web") state.setGrpcWebActiveEnvId(id);
      else if (p === "grpc") state.setGrpcActiveEnvId(id);
      else if (p === "sdk") state.setSdkActiveEnvId(id);
      else state.setRestActiveEnvId(id);
      const envs =
        p === "grpc-web" ? state.grpcWebEnvironments
        : p === "grpc" ? state.grpcEnvironments
        : p === "sdk" ? state.sdkEnvironments
        : state.restEnvironments;
      persistEnvironmentSnapshot(p, envs, id);
    },
    [protocol]
  );

  const addEnv =
    protocol === "grpc-web"
      ? useAppStore.getState().addGrpcWebEnvironment
      : protocol === "grpc"
        ? useAppStore.getState().addGrpcEnvironment
        : protocol === "sdk"
          ? useAppStore.getState().addSdkEnvironment
          : useAppStore.getState().addRestEnvironment;

  const updateEnv =
    protocol === "grpc-web"
      ? useAppStore.getState().updateGrpcWebEnvironment
      : protocol === "grpc"
        ? useAppStore.getState().updateGrpcEnvironment
        : protocol === "sdk"
          ? useAppStore.getState().updateSdkEnvironment
          : useAppStore.getState().updateRestEnvironment;

  const deleteEnv =
    protocol === "grpc-web"
      ? useAppStore.getState().deleteGrpcWebEnvironment
      : protocol === "grpc"
        ? useAppStore.getState().deleteGrpcEnvironment
        : protocol === "sdk"
          ? useAppStore.getState().deleteSdkEnvironment
          : useAppStore.getState().deleteRestEnvironment;

  const addEnvironment = useCallback(
    (env: Environment) => {
      addEnv(env);
      const next = [...environments, env];
      persistEnvironmentSnapshot(protocol, next, activeEnvId);
    },
    [protocol, environments, activeEnvId, addEnv]
  );

  const updateEnvironment = useCallback(
    (id: string, patch: Partial<Environment>) => {
      updateEnv(id, patch);
      const next = environments.map((e) =>
        e.id === id ? { ...e, ...patch } : e
      );
      persistEnvironmentSnapshot(protocol, next, activeEnvId);
    },
    [protocol, environments, activeEnvId, updateEnv]
  );

  const deleteEnvironment = useCallback(
    (id: string) => {
      deleteEnv(id);
      const next = environments.filter((e) => e.id !== id);
      const nextActive = activeEnvId === id ? null : activeEnvId;
      persistEnvironmentSnapshot(protocol, next, nextActive);
    },
    [protocol, environments, activeEnvId, deleteEnv]
  );

  return {
    environments,
    activeEnvId,
    activeEnv,
    setActiveEnvId,
    addEnvironment,
    updateEnvironment,
    deleteEnvironment,
    protocol,
  };
}
