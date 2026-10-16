import { useEffect, useMemo, useState } from "react";
import type { TopicDetail } from "@penguin/broker-contracts";
import {
  appendMetricSample,
  deriveMetricSeries,
  type BrokerMetricSample,
  type BrokerMetricQuality,
} from "@/lib/broker-phase-d";

export interface UseBrokerMetricSeriesOptions {
  environmentFingerprint?: string | null;
  observedAt?: string;
  state?: "ready" | "stale" | "partial" | "error";
  expectedIntervalMs?: number;
  maxSamples?: number;
}

export function useBrokerMetricSeries(
  detail: TopicDetail | null,
  options: UseBrokerMetricSeriesOptions = {},
): BrokerMetricSample[] {
  const {
    environmentFingerprint = null,
    observedAt,
    state = "ready",
    expectedIntervalMs = 10_000,
    maxSamples = 60,
  } = options;
  const [samples, setSamples] = useState<BrokerMetricSample[]>([]);
  const topic = detail?.topic ?? null;
  const current = useMemo(() => {
    if (!detail || !environmentFingerprint || !topic || !observedAt) return null;
    const observedAtMs = Date.parse(observedAt);
    if (!Number.isFinite(observedAtMs)) return null;
    const quality: BrokerMetricQuality = state === "stale" ? "stale" : "live";
    return {
      environmentFingerprint,
      topic,
      observedAt: observedAtMs,
      msgRateIn: detail.stats.msgRateIn,
      msgRateOut: detail.stats.msgRateOut,
      msgInCounter: detail.stats.msgInCounter,
      msgOutCounter: detail.stats.msgOutCounter,
      quality,
    } satisfies BrokerMetricSample;
  }, [detail, environmentFingerprint, observedAt, state, topic]);

  useEffect(() => {
    setSamples([]);
  }, [environmentFingerprint, topic]);

  useEffect(() => {
    if (!current) return;
    setSamples((previous) => {
      if (previous.some((sample) => sample.observedAt === current.observedAt)) return previous;
      return appendMetricSample(previous, current, maxSamples);
    });
  }, [current, maxSamples]);

  return deriveMetricSeries(samples, expectedIntervalMs);
}
