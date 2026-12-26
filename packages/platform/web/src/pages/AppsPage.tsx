import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  AppCatalog,
  type AppsCategoryFilter,
  type SelectedAppItem,
} from '../components/apps/appCatalog.tsx';
import { AppDetailView } from '../components/apps/appDetailView.tsx';
import { BackgroundTasksPanel } from '../components/apps/backgroundTasksPanel.tsx';
import { PairingApprovalList } from '../components/apps/pairingApprovalList.tsx';
import { AppHeader } from '../components/header.tsx';
import {
  getGatewayStatus,
  installMarketplaceSkill,
  listBackgroundTasks,
  listConnectors,
  listGatewayPairing,
  searchMarketplace,
  setApiKey,
  subscribeBackgroundTasks,
} from '../lib/api.ts';
import { loadSettings, loadTheme, saveTheme } from '../lib/storage.ts';
import type {
  AppConnectorSummary,
  BackgroundTaskRecord,
  GatewayPairingSnapshot,
  GatewayStatusResponse,
  MarketplaceSkill,
  MarketplaceSourceId,
} from '../lib/types.ts';
import '../styles/app.css';
import '../styles/mobile/apps.css';
import '../styles/desktop/apps.css';

function formatMs(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export default function AppsPage() {
  const [theme, setTheme] = useState<'light' | 'dark'>(loadTheme);
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusResponse | null>(null);
  const [pairing, setPairing] = useState<GatewayPairingSnapshot | null>(null);
  const [connectors, setConnectors] = useState<AppConnectorSummary[]>([]);
  const [tasks, setTasks] = useState<BackgroundTaskRecord[]>([]);
  const [tasksError, setTasksError] = useState('');
  const [sseConnected, setSseConnected] = useState(false);
  const [marketSkills, setMarketSkills] = useState<MarketplaceSkill[]>([]);
  const [marketSource, setMarketSource] = useState<'all' | MarketplaceSourceId>('all');
  const [filter, setFilter] = useState<AppsCategoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selected, setSelected] = useState<SelectedAppItem | null>(null);
  const [installingSkillKey, setInstallingSkillKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const saved = loadSettings();
    setApiKey(saved.apiKey);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    saveTheme(theme);
  }, [theme]);

  const upsertTask = useCallback((updated: BackgroundTaskRecord) => {
    setTasks((prev) => {
      const idx = prev.findIndex((t) => t.taskId === updated.taskId);
      if (idx === -1) {
        return [updated, ...prev].sort((a, b) => b.createdAt - a.createdAt);
      }
      const next = [...prev];
      next[idx] = updated;
      return next.sort((a, b) => b.createdAt - a.createdAt);
    });
  }, []);

  const refreshTasks = useCallback(async () => {
    try {
      const res = await listBackgroundTasks();
      setTasks(res.data);
      setTasksError('');
    } catch (err) {
      setTasksError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [gw, pair, conns, mkt] = await Promise.all([
        getGatewayStatus(),
        listGatewayPairing(),
        listConnectors(),
        searchMarketplace('', marketSource),
      ]);
      setGatewayStatus(gw);
      setPairing(pair);
      setConnectors(conns);
      setMarketSkills(mkt.data);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    await refreshTasks();
  }, [marketSource, refreshTasks]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Live SSE stream for background tasks with automatic polling fallback.
  useEffect(() => {
    const unsubscribe = subscribeBackgroundTasks({
      onConnectionChange: (connected) => setSseConnected(connected),
      onSnapshot: (payload) => {
        setTasks(payload.data);
        setTasksError('');
        if (payload.health) {
          setGatewayStatus((prev) => (prev ? { ...prev, health: payload.health } : prev));
        }
      },
      onTaskEvent: (ev) => {
        if (ev.type === 'task_deleted') {
          setTasks((prev) => prev.filter((t) => t.taskId !== ev.taskId));
        } else if (ev.task) {
          upsertTask(ev.task);
        }
      },
    });
    return unsubscribe;
  }, [upsertTask]);

  const hasActiveTasks = tasks.some((t) => t.status === 'queued' || t.status === 'running');
  useEffect(() => {
    if (sseConnected) return;
    const intervalMs = hasActiveTasks ? 4_000 : 12_000;
    const timer = setInterval(() => {
      void refreshTasks();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [sseConnected, hasActiveTasks, refreshTasks]);

  const handleInstallSkill = async (skill: MarketplaceSkill) => {
    const key = `${skill.source}:${skill.id}`;
    setInstallingSkillKey(key);
    try {
      await installMarketplaceSkill(skill.id, skill.source);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingSkillKey(null);
    }
  };

  const selectedChannel =
    selected?.kind === 'channel'
      ? gatewayStatus?.channels.find((c) => c.channelId === selected.channelId)
      : undefined;
  const selectedConnector =
    selected?.kind === 'connector'
      ? connectors.find((c) => c.id === selected.connectorId)
      : undefined;

  const connectedCount =
    (gatewayStatus?.channels.filter((c) => c.status === 'connected').length ?? 0) +
    connectors.filter((c) => c.connected).length;

  const health = gatewayStatus?.health;
  const lastError = health?.lastError;

  return (
    <div className="apps-shell">
      <AppHeader
        activeRoute="apps"
        theme={theme}
        pendingPairingCount={gatewayStatus?.pendingPairingCount}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
      />

      <main className="apps-main">
        <div className="apps-container">
          <div className="apps-hero">
            <div>
              <h1>Apps &amp; Plugins</h1>
              <p className="hint">
                Connect messaging channels (WhatsApp, Telegram, Discord, Webhooks), external APIs, MCP servers, and skills in one place.
              </p>
            </div>
            <div className="apps-hero-actions">
              <span className="hint">
                {connectedCount} active &middot; {gatewayStatus?.pendingPairingCount ?? 0} pending approvals
              </span>
              <button
                type="button"
                className="btn"
                disabled={loading}
                onClick={() => void refreshAll()}
              >
                <RefreshCw size={14} /> Refresh
              </button>
            </div>
          </div>

          {error ? (
            <div className="banner bad" role="alert">
              <span>{error}</span>
              <button type="button" className="btn" onClick={() => void refreshAll()}>
                Retry
              </button>
            </div>
          ) : null}

          {selectedChannel ? (
            <AppDetailView
              kind="channel"
              channel={selectedChannel}
              policies={pairing?.policies ?? []}
              pending={pairing?.pending ?? []}
              onBack={() => setSelected(null)}
              onRefresh={refreshAll}
            />
          ) : selectedConnector ? (
            <AppDetailView
              kind="connector"
              connector={selectedConnector}
              onBack={() => setSelected(null)}
              onRefresh={refreshAll}
            />
          ) : (
            <div className="apps-overview">
              {pairing && pairing.pending.length > 0 ? (
                <PairingApprovalList
                  policies={pairing.policies}
                  pending={pairing.pending}
                  onRefresh={refreshAll}
                />
              ) : null}

              {health ? (
                <section className="gw-health-card" aria-labelledby="gw-health-heading">
                  <div className="gw-health-head">
                    <h2 id="gw-health-heading">Gateway Health</h2>
                    <span className={`bg-tasks-status${health.healthy ? ' ok' : ' bad'}`}>
                      {health.healthy ? 'Healthy' : 'Needs attention'}
                    </span>
                  </div>
                  <div className="gw-health-metrics tabular-nums">
                    <div>
                      <span className="hint">Turns</span>
                      <strong>{health.totalTurns}</strong>
                    </div>
                    <div>
                      <span className="hint">Failed</span>
                      <strong>{health.failedTurns}</strong>
                    </div>
                    <div>
                      <span className="hint">Timed out</span>
                      <strong>{health.timedOutTurns}</strong>
                    </div>
                    <div>
                      <span className="hint">Avg TTFT</span>
                      <strong>{formatMs(health.timings.ttft?.avgMs)}</strong>
                    </div>
                    <div>
                      <span className="hint">Avg total</span>
                      <strong>{formatMs(health.timings.total?.avgMs)}</strong>
                    </div>
                    <div>
                      <span className="hint">Active queues</span>
                      <strong>{gatewayStatus?.activeQueues ?? 0}</strong>
                    </div>
                  </div>
                  {lastError ? (
                    <div className="gw-health-error" role="status">
                      <strong>Last error:</strong> {lastError.message}{' '}
                      <span className="hint mono">
                        ({lastError.event} · {lastError.corrId})
                      </span>
                    </div>
                  ) : null}
                </section>
              ) : null}

              <BackgroundTasksPanel
                tasks={tasks}
                loading={loading}
                error={tasksError}
                liveConnected={sseConnected}
                onRefresh={refreshTasks}
                onTaskUpdated={upsertTask}
              />

              <AppCatalog
                filter={filter}
                onFilterChange={setFilter}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                channels={gatewayStatus?.channels ?? []}
                connectors={connectors}
                marketSkills={marketSkills}
                marketSource={marketSource}
                onMarketSourceChange={setMarketSource}
                installingSkillKey={installingSkillKey}
                onInstallSkill={handleInstallSkill}
                onSelectItem={setSelected}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
