import {
  BookText,
  Bot,
  Boxes,
  Check,
  Download,
  Globe,
  Hash,
  Loader2,
  MessageSquare,
  Search,
  Server,
  Webhook,
} from 'lucide-react';
import type {
  AppConnectorSummary,
  ChannelStatusSnapshot,
  MarketplaceSkill,
  MarketplaceSourceId,
} from '../../lib/types.ts';

export type AppsCategoryFilter = 'all' | 'channels' | 'connectors' | 'marketplace';

export type SelectedAppItem =
  | { readonly kind: 'channel'; readonly channelId: string }
  | { readonly kind: 'connector'; readonly connectorId: string };

interface Props {
  readonly filter: AppsCategoryFilter;
  readonly onFilterChange: (next: AppsCategoryFilter) => void;
  readonly searchQuery: string;
  readonly onSearchChange: (q: string) => void;
  readonly channels: readonly ChannelStatusSnapshot[];
  readonly connectors: readonly AppConnectorSummary[];
  readonly marketSkills: readonly MarketplaceSkill[];
  readonly marketSource: 'all' | MarketplaceSourceId;
  readonly onMarketSourceChange: (src: 'all' | MarketplaceSourceId) => void;
  readonly installingSkillKey: string | null;
  readonly onInstallSkill: (skill: MarketplaceSkill) => Promise<void>;
  readonly onSelectItem: (item: SelectedAppItem) => void;
}

function channelIcon(channelId: string) {
  switch (channelId) {
    case 'whatsapp':
      return <MessageSquare size={18} />;
    case 'telegram':
      return <Bot size={18} />;
    case 'discord':
      return <Hash size={18} />;
    default:
      return <Webhook size={18} />;
  }
}

function channelDescription(channelId: string): string {
  switch (channelId) {
    case 'whatsapp':
      return 'Link your phone with an 8-character Baileys pairing code and chat over WhatsApp with full file upload/download.';
    case 'telegram':
      return 'Connect a Telegram BotFather token for polling or signed webhook updates with 4,096-char split replies.';
    case 'discord':
      return 'Stream Discord DMs & server mentions via Bot Gateway WebSocket with automatic attachment staging.';
    case 'webhook':
      return 'Connect custom apps using HMAC-SHA256 verified JSON webhooks and signed outbound callbacks.';
    default:
      return 'Messaging channel adapter routed into serialized agent sessions.';
  }
}

function connectorIcon(type: AppConnectorSummary['type']) {
  switch (type) {
    case 'openapi':
      return <Globe size={18} />;
    case 'github':
      return <Boxes size={18} />;
    case 'notion':
      return <BookText size={18} />;
    case 'mcp':
      return <Server size={18} />;
  }
}

function statusLabel(state: ChannelStatusSnapshot['status']): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'pairing':
      return 'Pairing active';
    case 'connecting':
      return 'Connecting';
    case 'error':
      return 'Attention needed';
    default:
      return 'Not connected';
  }
}

export function AppCatalog(props: Props) {
  const q = props.searchQuery.trim().toLowerCase();
  const filteredChannels = props.channels.filter(
    (c) =>
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.channelId.toLowerCase().includes(q) ||
      channelDescription(c.channelId).toLowerCase().includes(q),
  );
  const filteredConnectors = props.connectors.filter(
    (c) =>
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.type.toLowerCase().includes(q) ||
      c.description.toLowerCase().includes(q),
  );
  const filteredSkills = props.marketSkills.filter(
    (s) =>
      !q ||
      s.name.toLowerCase().includes(q) ||
      s.id.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q),
  );

  const showChannels = props.filter === 'all' || props.filter === 'channels';
  const showConnectors = props.filter === 'all' || props.filter === 'connectors';
  const showMarketplace = props.filter === 'all' || props.filter === 'marketplace';

  return (
    <div className="apps-catalog">
      <div className="apps-toolbar">
        <label className="apps-search">
          <Search size={15} />
          <input
            type="search"
            placeholder="Search messaging channels, connectors, or marketplace skills..."
            value={props.searchQuery}
            onChange={(e) => props.onSearchChange(e.target.value)}
          />
        </label>

        <div className="apps-filter-tabs" role="tablist" aria-label="App categories">
          {(
            [
              ['all', 'All'],
              ['channels', 'Messaging Channels'],
              ['connectors', 'App Connectors'],
              ['marketplace', 'Skills Marketplace'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={props.filter === key}
              className={props.filter === key ? 'apps-tab active' : 'apps-tab'}
              onClick={() => props.onFilterChange(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {showChannels ? (
        <section className="apps-section">
          <div className="apps-section-head">
            <h2>Messaging Channels</h2>
            <span className="hint">
              Serialized per-chat agent sessions with DM pairing security and automatic media staging
            </span>
          </div>

          <div className="apps-grid">
            {filteredChannels.map((ch) => (
              <article key={ch.channelId} className="apps-card">
                <div className="apps-card-top">
                  <span className="apps-card-icon">{channelIcon(ch.channelId)}</span>
                  <div className="apps-card-heading">
                    <h3>{ch.name}</h3>
                    <span className="apps-status-line">
                      <i
                        className={
                          ch.status === 'connected'
                            ? 'apps-dot ok'
                            : ch.status === 'pairing' || ch.status === 'connecting'
                              ? 'apps-dot warn'
                              : ch.status === 'error'
                                ? 'apps-dot bad'
                                : 'apps-dot'
                        }
                      />
                      <span>
                        {statusLabel(ch.status)}
                        {ch.botUsername ? ` · ${ch.botUsername}` : ''}
                        {ch.phoneNumber && ch.status === 'connected' ? ` · ${ch.phoneNumber}` : ''}
                      </span>
                    </span>
                  </div>
                </div>

                <p className="apps-card-desc">{channelDescription(ch.channelId)}</p>

                <div className="apps-card-foot">
                  <span className="hint">Policy: {ch.dmPolicy}</span>
                  <button
                    type="button"
                    className={ch.status === 'connected' ? 'btn' : 'btn primary'}
                    onClick={() => props.onSelectItem({ kind: 'channel', channelId: ch.channelId })}
                  >
                    {ch.status === 'connected' || ch.status === 'pairing' ? 'Manage' : 'Configure'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {showConnectors ? (
        <section className="apps-section">
          <div className="apps-section-head">
            <h2>App &amp; Tool Connectors</h2>
            <span className="hint">
              Register OpenAPI specs, GitHub, Notion, or remote MCP tools directly inside the Web UI
            </span>
          </div>

          <div className="apps-grid">
            {filteredConnectors.map((conn) => (
              <article key={conn.id} className="apps-card">
                <div className="apps-card-top">
                  <span className="apps-card-icon">{connectorIcon(conn.type)}</span>
                  <div className="apps-card-heading">
                    <h3>{conn.name}</h3>
                    <span className="apps-status-line">
                      <i className={conn.connected ? 'apps-dot ok' : 'apps-dot'} />
                      <span>
                        {conn.connected
                          ? `Connected · ${conn.tools.length} tool${conn.tools.length === 1 ? '' : 's'}`
                          : 'Not connected'}
                      </span>
                    </span>
                  </div>
                </div>

                <p className="apps-card-desc">{conn.description}</p>

                <div className="apps-card-foot">
                  <span className="hint mono">
                    {conn.connected && conn.tools.length > 0
                      ? conn.tools.slice(0, 2).join(', ')
                      : conn.type.toUpperCase()}
                  </span>
                  <button
                    type="button"
                    className={conn.connected ? 'btn' : 'btn primary'}
                    onClick={() => props.onSelectItem({ kind: 'connector', connectorId: conn.id })}
                  >
                    {conn.connected ? 'Manage' : 'Connect'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {showMarketplace ? (
        <section className="apps-section">
          <div className="apps-section-head">
            <div className="apps-section-title-row">
              <h2>Skills Marketplace</h2>
              <div className="apps-source-tabs">
                {(
                  [
                    ['all', 'All Sources'],
                    ['product', 'Product'],
                    ['claude', 'Claude'],
                    ['openai', 'OpenAI'],
                  ] as const
                ).map(([src, label]) => (
                  <button
                    key={src}
                    type="button"
                    className={props.marketSource === src ? 'apps-subtab active' : 'apps-subtab'}
                    onClick={() => props.onMarketSourceChange(src)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <span className="hint">
              One-click autonomous SKILL.md installation into workspace skills
            </span>
          </div>

          <div className="apps-grid">
            {filteredSkills.map((skill) => {
              const key = `${skill.source}:${skill.id}`;
              const installing = props.installingSkillKey === key;
              return (
                <article key={key} className="apps-card">
                  <div className="apps-card-top">
                    <div className="apps-card-heading">
                      <h3>{skill.name}</h3>
                      <span className="apps-status-line">
                        <span className="hint">Source: {skill.source}</span>
                      </span>
                    </div>
                  </div>
                  <p className="apps-card-desc">{skill.description}</p>
                  <div className="apps-card-foot">
                    <span className="hint mono">{skill.id}</span>
                    {skill.installed ? (
                      <span className="installed-mark">
                        <Check size={14} /> Installed
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        disabled={installing}
                        onClick={() => void props.onInstallSkill(skill)}
                      >
                        {installing ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                        <span>Install</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
