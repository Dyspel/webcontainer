/**
 * Process-level counters surfaced via GET /v1/metrics in Prometheus
 * text exposition format. Cheap to maintain (atomic increments on a
 * plain object), no external deps.
 */

export interface Counter {
  inc(by?: number): void;
  value(): number;
}

function makeCounter(): Counter {
  let v = 0;
  return {
    inc(by = 1) {
      v += by;
    },
    value() {
      return v;
    },
  };
}

export interface MetricsRegistry {
  readonly eventsIngestedTotal: Counter;
  readonly eventsRateLimitedTotal: Counter;
  readonly intentsIngestedTotal: Counter;
  readonly snapshotsTotal: Counter;
  readonly snapshotBytesTotal: Counter;
  readonly ingestConnectionsOpenedTotal: Counter;
  readonly ingestConnectionsSupersededTotal: Counter;
  readonly subscribeConnectionsOpenedTotal: Counter;
  readonly mirrorLoadsTotal: Counter;
  readonly recoveryPayloadsTotal: Counter;
  /** Active counts — not really counters, but expose as gauges. */
  activeIngestConnections(): number;
  activeSubscribers(): number;
  setActiveIngest(n: number): void;
  setActiveSubscribers(n: number): void;
  /** Render Prometheus text exposition. */
  render(): string;
}

export function createMetrics(processStart: number = Date.now()): MetricsRegistry {
  const counters: Record<string, Counter> = {
    teleport_events_ingested_total: makeCounter(),
    teleport_events_rate_limited_total: makeCounter(),
    teleport_intents_ingested_total: makeCounter(),
    teleport_snapshots_total: makeCounter(),
    teleport_snapshot_bytes_total: makeCounter(),
    teleport_ingest_connections_opened_total: makeCounter(),
    teleport_ingest_connections_superseded_total: makeCounter(),
    teleport_subscribe_connections_opened_total: makeCounter(),
    teleport_mirror_loads_total: makeCounter(),
    teleport_recovery_payloads_total: makeCounter(),
  };
  let activeIngest = 0;
  let activeSubs = 0;
  return {
    eventsIngestedTotal: counters.teleport_events_ingested_total,
    eventsRateLimitedTotal: counters.teleport_events_rate_limited_total,
    intentsIngestedTotal: counters.teleport_intents_ingested_total,
    snapshotsTotal: counters.teleport_snapshots_total,
    snapshotBytesTotal: counters.teleport_snapshot_bytes_total,
    ingestConnectionsOpenedTotal: counters.teleport_ingest_connections_opened_total,
    ingestConnectionsSupersededTotal: counters.teleport_ingest_connections_superseded_total,
    subscribeConnectionsOpenedTotal: counters.teleport_subscribe_connections_opened_total,
    mirrorLoadsTotal: counters.teleport_mirror_loads_total,
    recoveryPayloadsTotal: counters.teleport_recovery_payloads_total,
    activeIngestConnections: () => activeIngest,
    activeSubscribers: () => activeSubs,
    setActiveIngest(n) { activeIngest = n; },
    setActiveSubscribers(n) { activeSubs = n; },
    render() {
      const lines: string[] = [];
      const uptime = Math.floor((Date.now() - processStart) / 1000);
      lines.push('# HELP teleport_uptime_seconds Seconds since process start.');
      lines.push('# TYPE teleport_uptime_seconds counter');
      lines.push(`teleport_uptime_seconds ${uptime}`);
      for (const [name, c] of Object.entries(counters)) {
        lines.push(`# TYPE ${name} counter`);
        lines.push(`${name} ${c.value()}`);
      }
      lines.push('# TYPE teleport_active_ingest_connections gauge');
      lines.push(`teleport_active_ingest_connections ${activeIngest}`);
      lines.push('# TYPE teleport_active_subscribers gauge');
      lines.push(`teleport_active_subscribers ${activeSubs}`);
      return lines.join('\n') + '\n';
    },
  };
}
