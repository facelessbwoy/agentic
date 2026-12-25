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

export default function AppsPage() {
  const [theme, setTheme] = useState<'light' | 'dark'>(loadTheme);
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusResponse | null>(null);
  const [pairing, setPairing] = useState<GatewayPairingSnapshot | null>(null);
  const [connectors, setConnectors] = useState<AppConnectorSummary[]>([]);
  const [tasks, setTasks] = useState<BackgroundTaskRecord[]>([]);
  const [tasksError, setTasksError] = useState('');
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

  const hasActiveTasks = tasks.some((t) => t.status === 'queued' || t.status === 'running');
  useEffect(() => {
    if (!hasActiveTasks) return;
    const timer = setInterval(() => {
      void refreshTasks();
    }, 4_000);
    return () => clearInterval(timer);
  }, [hasActiveTasks, refreshTasks]);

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

              <BackgroundTasksPanel
                tasks={tasks}
                loading={loading}
                error={tasksError}
                onRefresh={refreshTasks}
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
