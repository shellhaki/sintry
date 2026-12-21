import type { Alert, Database } from "./api.ts";
import type { HealthState } from "./format.ts";

/** Pure Overview metrics (v12): every number traces to API rows. */
export interface OverviewMetrics {
  total: number;
  verified: number;
  failing: number;
  attention: number;
  openAlerts: number;
  storageBytes: number;
  lastProofAt: string | null;
  byHealth: Record<HealthState, number>;
  needsAttention: Database[];
}

const RANK: Record<HealthState, number> = {
  failing: 0, degraded: 1, pending: 2, paused: 3, healthy: 4,
};

export function computeOverview(databases: Database[], alerts: Alert[]): OverviewMetrics {
  const byHealth: Record<HealthState, number> = {
    healthy: 0, degraded: 0, failing: 0, pending: 0, paused: 0,
  };
  for (const db of databases) byHealth[db.health] += 1;
  const lastProofAt = databases
    .map((d) => d.lastVerifiedBackupAt)
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1) ?? null;
  return {
    total: databases.length,
    verified: byHealth.healthy,
    failing: byHealth.failing,
    attention: byHealth.failing + byHealth.degraded,
    openAlerts: alerts.filter((a) => a.status === "open" || a.status === "acknowledged").length,
    storageBytes: databases.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0),
    lastProofAt,
    byHealth,
    needsAttention: databases
      .filter((d) => d.health === "failing" || d.health === "degraded")
      .sort((a, b) => RANK[a.health] - RANK[b.health] || a.name.localeCompare(b.name)),
  };
}
