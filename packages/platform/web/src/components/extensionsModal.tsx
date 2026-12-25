import { useState, useEffect } from 'react';
import { X, Sparkles, Server, Plus, Trash2, CheckCircle2 } from 'lucide-react';
import type { SkillItem, PluginItem } from '../types/agent.ts';
import {
  fetchSkills,
  createSkill,
  deleteSkill,
  fetchPlugins,
  createPlugin,
  deletePlugin,
} from '../lib/api.ts';

export interface ExtensionsModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onExtensionsUpdated?: () => void;
}

export function ExtensionsModal({ isOpen, onClose, onExtensionsUpdated }: ExtensionsModalProps) {
  const [activeTab, setActiveTab] = useState<'skills' | 'plugins'>('skills');
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // New Skill form state
  const [newSkillName, setNewSkillName] = useState('');
  const [newSkillDesc, setNewSkillDesc] = useState('');
  const [newSkillTrigger, setNewSkillTrigger] = useState('');
  const [newSkillContent, setNewSkillContent] = useState('');

  // New Plugin form state
  const [newPluginName, setNewPluginName] = useState('');
  const [newPluginVersion, setNewPluginVersion] = useState('1.0.0');
  const [newPluginMcpUrl, setNewPluginMcpUrl] = useState('');

  useEffect(() => {
    if (isOpen) {
      loadAll();
    }
  }, [isOpen]);

  async function loadAll() {
    setLoading(true);
    setStatusMsg(null);
    try {
      const [sList, pList] = await Promise.all([fetchSkills(), fetchPlugins()]);
      setSkills(sList);
      setPlugins(pList);
    } catch (err) {
      console.error('Failed to load extensions:', err);
    } finally {
      setLoading(false);
    }
  }

  async function handleAddSkill() {
    if (!newSkillName.trim()) return;
    setLoading(true);
    try {
      await createSkill({
        name: newSkillName.trim(),
        description: newSkillDesc.trim(),
        trigger: newSkillTrigger.trim() || undefined,
        content: newSkillContent.trim() || undefined,
      });
      setNewSkillName('');
      setNewSkillDesc('');
      setNewSkillTrigger('');
      setNewSkillContent('');
      setStatusMsg('Skill registered successfully');
      await loadAll();
      onExtensionsUpdated?.();
    } catch (err) {
      console.error('Failed to add skill:', err);
    } finally {
      setLoading(false);
    }
  }

  async function handleDeleteSkill(id: string) {
    setLoading(true);
    try {
      await deleteSkill(id);
      await loadAll();
      onExtensionsUpdated?.();
    } catch (err) {
      console.error('Failed to delete skill:', err);
    } finally {
      setLoading(false);
    }
  }

  async function handleAddPlugin() {
    if (!newPluginName.trim()) return;
    setLoading(true);
    try {
      await createPlugin({
        name: newPluginName.trim(),
        version: newPluginVersion.trim() || '1.0.0',
        mcpServers: newPluginMcpUrl.trim()
          ? [{ name: newPluginName.trim(), transport: 'sse', url: newPluginMcpUrl.trim() }]
          : [],
      });
      setNewPluginName('');
      setNewPluginMcpUrl('');
      setStatusMsg('Plugin registered successfully');
      await loadAll();
      onExtensionsUpdated?.();
    } catch (err) {
      console.error('Failed to add plugin:', err);
    } finally {
      setLoading(false);
    }
  }

  async function handleDeletePlugin(id: string) {
    setLoading(true);
    try {
      await deletePlugin(id);
      await loadAll();
      onExtensionsUpdated?.();
    } catch (err) {
      console.error('Failed to delete plugin:', err);
    } finally {
      setLoading(false);
    }
  }

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 200,
        padding: '16px',
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '680px',
          maxHeight: '85vh',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          boxShadow: '0 8px 30px rgba(0, 0, 0, 0.2)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div
          style={{
            padding: '14px 20px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: '16px', fontWeight: 600, color: 'var(--text-primary)' }}>
              Extensions & Capabilities
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flat-btn flat-btn-secondary"
            style={{ padding: 4 }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Tab switcher */}
        <div
          style={{
            display: 'flex',
            borderBottom: '1px solid var(--border)',
            backgroundColor: 'var(--surface-sunken)',
            padding: '0 20px',
          }}
        >
          <button
            type="button"
            onClick={() => setActiveTab('skills')}
            style={{
              padding: '10px 16px',
              border: 'none',
              background: 'none',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 500,
              color: activeTab === 'skills' ? 'var(--accent)' : 'var(--text-secondary)',
              borderBottom: activeTab === 'skills' ? '2px solid var(--accent)' : '2px solid transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Sparkles size={14} />
            <span>Domain Skills ({skills.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('plugins')}
            style={{
              padding: '10px 16px',
              border: 'none',
              background: 'none',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 500,
              color: activeTab === 'plugins' ? 'var(--accent)' : 'var(--text-secondary)',
              borderBottom: activeTab === 'plugins' ? '2px solid var(--accent)' : '2px solid transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Server size={14} />
            <span>MCP Plugins ({plugins.length})</span>
          </button>
        </div>

        {statusMsg && (
          <div
            style={{
              padding: '8px 20px',
              backgroundColor: 'var(--surface-sunken)',
              borderBottom: '1px solid var(--border-subtle)',
              fontSize: '12px',
              color: 'var(--success)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <CheckCircle2 size={14} />
            <span>{statusMsg}</span>
          </div>
        )}

        {/* Tab Content */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '20px' }}>
          {activeTab === 'skills' ? (
            <div>
              {/* Existing Skills List */}
              <div style={{ marginBottom: 20 }}>
                <h3 style={{ fontSize: '13px', fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>
                  Active Domain Skills
                </h3>
                {skills.length === 0 ? (
                  <p style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                    No custom skills registered yet.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {skills.map((skill) => (
                      <div
                        key={skill.id}
                        style={{
                          padding: '10px 14px',
                          backgroundColor: 'var(--surface-sunken)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: 'var(--radius-md)',
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600, fontSize: '13px' }}>{skill.name}</span>
                            {skill.trigger && (
                              <span className="pill-badge pill-neutral" style={{ fontSize: '10.5px' }}>
                                trigger: {skill.trigger}
                              </span>
                            )}
                          </div>
                          <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: 4 }}>
                            {skill.description}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteSkill(skill.id)}
                          className="flat-btn flat-btn-secondary"
                          style={{ padding: '4px 6px', color: 'var(--error)' }}
                          title="Remove skill"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add Skill Form */}
              <div
                style={{
                  padding: '14px',
                  backgroundColor: 'var(--surface-sunken)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <h4 style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: 10 }}>
                  Register New Skill
                </h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <input
                    type="text"
                    placeholder="Skill Name (e.g. cloudsql-schema)"
                    value={newSkillName}
                    onChange={(e) => setNewSkillName(e.target.value)}
                    style={{
                      padding: '7px 10px',
                      fontSize: '12.5px',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <input
                    type="text"
                    placeholder="Brief description of instructions"
                    value={newSkillDesc}
                    onChange={(e) => setNewSkillDesc(e.target.value)}
                    style={{
                      padding: '7px 10px',
                      fontSize: '12.5px',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <textarea
                    placeholder="Instructions / markdown prompt injected when activated..."
                    value={newSkillContent}
                    onChange={(e) => setNewSkillContent(e.target.value)}
                    rows={3}
                    style={{
                      padding: '7px 10px',
                      fontSize: '12.5px',
                      fontFamily: 'var(--font-mono)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleAddSkill}
                    disabled={!newSkillName.trim() || loading}
                    className="flat-btn flat-btn-primary"
                    style={{
                      alignSelf: 'flex-start',
                      padding: '6px 14px',
                      fontSize: '12.5px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <Plus size={14} />
                    <span>Save Skill</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div>
              {/* Existing Plugins List */}
              <div style={{ marginBottom: 20 }}>
                <h3 style={{ fontSize: '13px', fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>
                  Installed MCP Plugins
                </h3>
                {plugins.length === 0 ? (
                  <p style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                    No MCP plugins installed yet.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {plugins.map((plugin) => (
                      <div
                        key={plugin.id}
                        style={{
                          padding: '10px 14px',
                          backgroundColor: 'var(--surface-sunken)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: 'var(--radius-md)',
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600, fontSize: '13px' }}>{plugin.name}</span>
                            <span className="pill-badge pill-neutral" style={{ fontSize: '10.5px' }}>
                              v{plugin.version}
                            </span>
                            {plugin.mcpServers?.map((m) => (
                              <span
                                key={m.name}
                                className="pill-badge pill-neutral"
                                style={{ fontSize: '10px' }}
                              >
                                {m.name} ({m.transport})
                              </span>
                            ))}
                          </div>
                          {plugin.description && (
                            <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: 4 }}>
                              {plugin.description}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeletePlugin(plugin.id)}
                          className="flat-btn flat-btn-secondary"
                          style={{ padding: '4px 6px', color: 'var(--error)' }}
                          title="Remove plugin"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add Plugin Form */}
              <div
                style={{
                  padding: '14px',
                  backgroundColor: 'var(--surface-sunken)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <h4 style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: 10 }}>
                  Register Remote MCP Server Plugin
                </h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <input
                    type="text"
                    placeholder="Plugin Name (e.g. github-mcp)"
                    value={newPluginName}
                    onChange={(e) => setNewPluginName(e.target.value)}
                    style={{
                      padding: '7px 10px',
                      fontSize: '12.5px',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <input
                    type="text"
                    placeholder="MCP Server URL (e.g. http://localhost:8080/sse)"
                    value={newPluginMcpUrl}
                    onChange={(e) => setNewPluginMcpUrl(e.target.value)}
                    style={{
                      padding: '7px 10px',
                      fontSize: '12.5px',
                      fontFamily: 'var(--font-mono)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleAddPlugin}
                    disabled={!newPluginName.trim() || loading}
                    className="flat-btn flat-btn-primary"
                    style={{
                      alignSelf: 'flex-start',
                      padding: '6px 14px',
                      fontSize: '12.5px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <Plus size={14} />
                    <span>Install Plugin</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
