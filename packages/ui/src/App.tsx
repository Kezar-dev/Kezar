import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Database,
  GitMerge,
  Globe,
  History,
  Inbox,
  Keyboard,
  Lock,
  Mail,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react';
import type {
  ConfigSummary,
  InboundTriggerInput,
  OccCheckResult,
  SessionDetail,
  SessionSummary,
} from '@kezar/core';
import {
  approveSession,
  checkSessionOcc,
  editStagedOp,
  fetchConfigSummary,
  fetchSessionDetail,
  fetchSessions,
  getEventsUrl,
  mergeSession,
  rebaseSession,
  rejectSession,
  triggerInboundTicket,
} from './api.js';
import { PrList, filterSessions, type PrFilterTab } from './components/PrList.js';
import { PolicyBar } from './components/PolicyBar.js';
import { ConflictBanner, PartialFailureBanner } from './components/ConflictBanner.js';
import { PostgresDiffView } from './components/PostgresDiffView.js';
import { StripeDiffView } from './components/StripeDiffView.js';
import { EmailDiffView } from './components/EmailDiffView.js';
import { HttpDiffView } from './components/HttpDiffView.js';
import { ExecutionDagView } from './components/ExecutionDagView.js';
import { OccSnapshotsView } from './components/OccSnapshotsView.js';
import { AuditTrailView } from './components/AuditTrailView.js';
import { MergeConfirmModal } from './components/MergeConfirmModal.js';
import { TriggerTicketModal } from './components/TriggerTicketModal.js';
import { GovernanceModal } from './components/GovernanceModal.js';
import { OverviewTab } from './components/OverviewTab.js';
import { formatCents, formatRelativeTime, humanStatusLabel, statusPillClass } from './components/shared.js';

type DetailTab = 'overview' | 'diff' | 'plan' | 'occ' | 'audit';

function readInitialSessionIdFromPath(): string | null {
  const match = /^\/prs\/([^/]+)$/.exec(window.location.pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export const App: React.FC = () => {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [mode, setMode] = useState<string>('review_required');
  const [configSummary, setConfigSummary] = useState<ConfigSummary | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(() => readInitialSessionIdFromPath());
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;

  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [liveOccCheck, setLiveOccCheck] = useState<OccCheckResult | null>(null);
  const [checkingOcc, setCheckingOcc] = useState(false);
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterTab, setFilterTab] = useState<PrFilterTab>('ALL');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sseState, setSseState] = useState<'connected' | 'reconnecting'>('connected');
  const [showMergeModal, setShowMergeModal] = useState(false);
  const [showTriggerModal, setShowTriggerModal] = useState(false);
  const [showGovernanceModal, setShowGovernanceModal] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const loadSeqRef = useRef(0);

  const loadSessions = useCallback(async () => {
    try {
      const data = await fetchSessions();
      setSessions(data.sessions);
      setMode(data.mode);
      if (!selectedIdRef.current && data.sessions.length > 0) {
        setSelectedId(data.sessions[0].id);
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++loadSeqRef.current;
    try {
      const d = await fetchSessionDetail(id);
      if (loadSeqRef.current !== seq || selectedIdRef.current !== id) {
        return;
      }
      setDetail(d);
      setLiveOccCheck(null);
      setErrorMsg(null);
    } catch (err) {
      if (loadSeqRef.current !== seq || selectedIdRef.current !== id) {
        return;
      }
      setErrorMsg((err as Error).message);
    }
  }, []);

  // Load initial list & config summary once
  useEffect(() => {
    void loadSessions();
    void fetchConfigSummary().then(setConfigSummary).catch(() => {});
  }, [loadSessions]);

  // Load selected detail & sync URL cleanly
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    if (window.location.pathname !== `/prs/${selectedId}`) {
      window.history.pushState(null, '', `/prs/${selectedId}`);
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // Browser back/forward support
  useEffect(() => {
    const onPopState = () => {
      const next = readInitialSessionIdFromPath();
      if (next) setSelectedId(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Single persistent SSE connection across session changes (uses selectedIdRef!)
  useEffect(() => {
    const evtSource = new EventSource(getEventsUrl());
    const refresh = (ev: MessageEvent) => {
      void loadSessions();
      try {
        const parsed = JSON.parse(ev.data) as { session_id?: string };
        const currentSelected = selectedIdRef.current;
        if (parsed.session_id && parsed.session_id === currentSelected) {
          void loadDetail(currentSelected);
        }
      } catch {
        // ignore parse errors
      }
    };
    const types = [
      'session.created',
      'op.staged',
      'op.edited',
      'session.submitted',
      'session.approved',
      'session.rebased',
      'session.merged',
      'session.conflict',
      'session.rolled_back',
      'session.partial_failure',
      'session.rejected',
    ];
    for (const t of types) {
      evtSource.addEventListener(t, refresh);
    }
    evtSource.onopen = () => setSseState('connected');
    evtSource.onerror = () => setSseState('reconnecting');

    return () => {
      evtSource.close();
    };
  }, [loadSessions, loadDetail]);

  const executeMerge = useCallback(async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setShowMergeModal(false);
    try {
      const updated = await mergeSession(detail.session.id, detail.plan_hash);
      setDetail(updated);
      setLiveOccCheck(null);
      await loadSessions();
    } catch (err) {
      setErrorMsg((err as Error).message);
      await Promise.all([loadSessions(), loadDetail(detail.session.id)]);
    } finally {
      setBusy(false);
    }
  }, [detail, loadSessions, loadDetail]);

  const handleRequestMerge = useCallback(() => {
    if (!detail || busy) return;
    const hasIrrev = detail.ops.some(
      (op) => op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4',
    );
    if (hasIrrev) {
      setShowMergeModal(true);
    } else {
      void executeMerge();
    }
  }, [detail, busy, executeMerge]);

  const handleReject = useCallback(async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await rejectSession(detail.session.id);
      setDetail(updated);
      await loadSessions();
    } catch (err) {
      setErrorMsg((err as Error).message);
      await Promise.all([loadSessions(), loadDetail(detail.session.id)]);
    } finally {
      setBusy(false);
    }
  }, [detail, loadSessions, loadDetail]);

  const handleCheckLiveOcc = useCallback(async () => {
    if (!detail) return;
    setCheckingOcc(true);
    setErrorMsg(null);
    try {
      const res = await checkSessionOcc(detail.session.id);
      setLiveOccCheck(res);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setCheckingOcc(false);
    }
  }, [detail]);

  const handleApprove = useCallback(async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await approveSession(detail.session.id, detail.plan_hash);
      setDetail(updated);
      await loadSessions();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, [detail, loadSessions]);

  const handleRebase = useCallback(async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await rebaseSession(detail.session.id);
      setDetail(updated);
      setLiveOccCheck(null);
      await loadSessions();
    } catch (err) {
      setErrorMsg((err as Error).message);
      await Promise.all([loadSessions(), loadDetail(detail.session.id)]);
    } finally {
      setBusy(false);
    }
  }, [detail, loadSessions, loadDetail]);

  const handleTriggerTicket = useCallback(
    async (input: InboundTriggerInput) => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await triggerInboundTicket(input);
        setShowTriggerModal(false);
        await loadSessions();
        setSelectedId(res.session_id);
      } finally {
        setBusy(false);
      }
    },
    [loadSessions],
  );

  const handleEditEmail = useCallback(
    async (opId: string, patch: { to: string; subject: string; body_text: string }) => {
      if (!detail) return;
      setErrorMsg(null);
      try {
        const updated = await editStagedOp(detail.session.id, opId, patch);
        setDetail(updated);
        await loadSessions();
      } catch (err) {
        setErrorMsg((err as Error).message);
        await Promise.all([loadSessions(), loadDetail(detail.session.id)]);
        throw err;
      }
    },
    [detail, loadSessions, loadDetail],
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey;

      if (e.key === 'Escape') {
        setShowMergeModal(false);
        setShowShortcuts(false);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !inInput && !busy) {
        if (showMergeModal) {
          e.preventDefault();
          void executeMerge();
          return;
        }
        const st = detail?.session.status;
        if (st === 'READY_FOR_REVIEW' || st === 'AUTO_APPROVED') {
          e.preventDefault();
          handleRequestMerge();
        }
        return;
      }
      if (inInput || hasModifier) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((v) => !v);
      } else if (e.key === '1') setActiveTab('diff');
      else if (e.key === '2') setActiveTab('plan');
      else if (e.key === '3') setActiveTab('occ');
      else if (e.key === '4') setActiveTab('audit');
      else if (
        e.key === 'c' &&
        detail &&
        detail.occ_fingerprints.length > 0 &&
        detail.session.status !== 'MERGED' &&
        detail.session.status !== 'REJECTED'
      ) {
        void handleCheckLiveOcc();
      } else if (e.key === 'j' || e.key === 'k') {
        const visible = filterSessions(sessions, filterTab, searchQuery);
        if (visible.length === 0) return;
        const idx = visible.findIndex((s) => s.id === selectedId);
        const nextIdx =
          e.key === 'j'
            ? (idx + 1) % visible.length
            : (idx - 1 + visible.length) % visible.length;
        setSelectedId(visible[nextIdx].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    sessions,
    filterTab,
    searchQuery,
    selectedId,
    detail,
    busy,
    showMergeModal,
    executeMerge,
    handleRequestMerge,
    handleCheckLiveOcc,
  ]);

  const canMerge =
    detail?.session.status === 'READY_FOR_REVIEW' ||
    detail?.session.status === 'AUTO_APPROVED';
  const canReject =
    detail?.session.status === 'OPEN' ||
    detail?.session.status === 'READY_FOR_REVIEW' ||
    detail?.session.status === 'CONFLICT' ||
    detail?.session.status === 'BLOCKED_BY_POLICY';

  // KPI computations for selected PR
  let kpiPgRows = 0;
  let kpiStripeCents = 0;
  let kpiEmails = 0;
  let kpiHttp = 0;
  if (detail) {
    for (const op of detail.ops) {
      if (!op.diff_json) continue;
      if (op.diff_json.kind === 'postgres') kpiPgRows += op.diff_json.rows.length;
      else if (op.diff_json.kind === 'stripe') kpiStripeCents += op.diff_json.amount_delta_cents;
      else if (op.diff_json.kind === 'email') kpiEmails += 1;
      else if (op.diff_json.kind === 'http') kpiHttp += 1;
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span>Kezar</span>
          <span className="brand-sep">/</span>
          <span className="brand-sub">Approvals</span>
        </div>

        <div className="topbar-meta">
          <span className="sse-pill" title="Live connection to Kezar daemon">
            <span className={`sse-dot ${sseState === 'reconnecting' ? 'reconnecting' : ''}`} />
            {sseState === 'connected' ? 'Live' : 'Reconnecting'}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowGovernanceModal(true)}
            title="Inspect policy guardrails and export SOC2 / compliance audit logs"
          >
            <Shield size={12} />
            Audit &amp; Policy
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowTriggerModal(true)}
            title="Simulate an inbound email, Slack message, or support ticket"
          >
            <Inbox size={12} />
            + Incoming Ticket
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowShortcuts(true)}
            title="Keyboard shortcuts (?)"
          >
            <Keyboard size={12} />
            ?
          </button>
        </div>
      </header>

      <div className="main-grid">
        <PrList
          sessions={sessions}
          selectedId={selectedId}
          searchQuery={searchQuery}
          filterTab={filterTab}
          searchInputRef={searchInputRef}
          onSearchChange={setSearchQuery}
          onFilterChange={setFilterTab}
          onSelect={setSelectedId}
        />

        <main className="detail-pane">
          {errorMsg && (
            <div className="banner-partial" role="alert">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{errorMsg}</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setErrorMsg(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {!detail ? (
            <div className="empty-state">
              <GitMerge size={36} style={{ marginBottom: 12, opacity: 0.55 }} />
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-muted)' }}>
                Select an Action PR from the left queue
              </div>
              <div style={{ fontSize: 12, marginTop: 6 }}>
                Every Postgres, Stripe, HTTP webhook, and Email action is staged before 1-click commit.
              </div>
            </div>
          ) : (
            <>
              <div className="pr-header">
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
                    <span className={`chip ${statusPillClass(detail.session.status)}`}>
                      {humanStatusLabel(detail.session.status)}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                      {detail.session.created_by ? `Opened by ${detail.session.created_by.label} · ` : ''}
                      {formatRelativeTime(detail.session.updated_at)}
                    </span>
                  </div>
                  <h1 className="pr-title">{detail.session.title}</h1>
                  {detail.session.summary && (
                    <p className="pr-exec-summary">{detail.session.summary}</p>
                  )}
                </div>

                <div className="action-bar">
                  {detail.occ_fingerprints.length > 0 &&
                    detail.session.status !== 'MERGED' &&
                    detail.session.status !== 'REJECTED' && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={checkingOcc || busy}
                      onClick={() => void handleCheckLiveOcc()}
                      title="Verify live production data has not changed (shortcut: c)"
                    >
                      <RefreshCw size={14} />
                      {checkingOcc ? 'Checking...' : 'Verify live data'}
                    </button>
                  )}
                  {detail.required_approvals > 1 && detail.session.status === 'READY_FOR_REVIEW' && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={() => void handleApprove()}
                      title={`Record reviewer approval (${detail.approvals.length}/${detail.required_approvals})`}
                    >
                      <Check size={14} />
                      Approve ({detail.approvals.length}/{detail.required_approvals})
                    </button>
                  )}
                  {(() => {
                    const mutOps = detail.ops.filter((o) => o.reversibility_tier !== 'R0');
                    const isDenyEmailOnly =
                      /^\[DENI(ED|Y)/i.test(detail.session.title ?? '') &&
                      mutOps.length > 0 &&
                      mutOps.every((o) => o.connector === 'email');
                    return (
                      <>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={!canReject || busy}
                          onClick={() => void handleReject()}
                        >
                          <X size={14} />
                          {isDenyEmailOnly ? 'Discard Draft' : 'Decline'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!canMerge || busy}
                          onClick={handleRequestMerge}
                        >
                          <Check size={14} />
                          {busy
                            ? 'Applying...'
                            : isDenyEmailOnly
                              ? 'Send Denial Email'
                              : 'Approve & Execute'}
                        </button>
                      </>
                    );
                  })()}
                </div>
              </div>

              {detail.session.status === 'CONFLICT' && (
                <ConflictBanner
                  conflicts={detail.conflicts}
                  variant="conflict"
                  onRebase={() => void handleRebase()}
                  busy={busy}
                />
              )}

              {liveOccCheck && liveOccCheck.conflicts.length > 0 && (
                <ConflictBanner conflicts={liveOccCheck.conflicts} variant="live_preview" />
              )}

              {liveOccCheck && liveOccCheck.conflicts.length === 0 && detail.session.status !== 'CONFLICT' && (
                <div className="banner-ok">
                  <span>
                    <Activity size={14} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
                    Live data verified at {new Date(liveOccCheck.checked_at).toLocaleTimeString()} — nothing has changed since this request was prepared.
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setLiveOccCheck(null)}
                  >
                    Hide
                  </button>
                </div>
              )}

              {detail.session.status === 'PARTIAL_FAILURE' && (
                <PartialFailureBanner ops={detail.ops} />
              )}

              <div className="tab-bar" role="tablist" aria-label="Action PR Details">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'overview'}
                  className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
                  onClick={() => setActiveTab('overview')}
                >
                  Overview
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'diff'}
                  className={`tab-btn ${activeTab === 'diff' ? 'active' : ''}`}
                  onClick={() => setActiveTab('diff')}
                >
                  <Database size={13} />
                  Technical Diff
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'plan'}
                  className={`tab-btn ${activeTab === 'plan' ? 'active' : ''}`}
                  onClick={() => setActiveTab('plan')}
                >
                  <Globe size={13} />
                  Execution Plan
                  <span className="tab-count">{detail.ops.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'occ'}
                  className={`tab-btn ${activeTab === 'occ' ? 'active' : ''}`}
                  onClick={() => setActiveTab('occ')}
                >
                  <Lock size={13} />
                  OCC Snapshots
                  <span className="tab-count">{detail.occ_fingerprints.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'audit'}
                  className={`tab-btn ${activeTab === 'audit' ? 'active' : ''}`}
                  onClick={() => setActiveTab('audit')}
                >
                  <History size={13} />
                  Audit Trail
                  <span className="tab-count">{detail.audit_events.length}</span>
                </button>
              </div>

              {activeTab === 'overview' && (
                <>
                  <OverviewTab
                    detail={detail}
                    canEditEmail={
                      detail.session.status === 'READY_FOR_REVIEW' ||
                      detail.session.status === 'BLOCKED_BY_POLICY'
                    }
                    onEditEmail={handleEditEmail}
                  />
                  <PolicyBar results={detail.policy_results} defaultCollapsed />
                </>
              )}

              {activeTab === 'diff' && (
                <>
                  <PolicyBar results={detail.policy_results} />
                  <PostgresDiffView ops={detail.ops} />
                  <StripeDiffView ops={detail.ops} />
                  <EmailDiffView
                    ops={detail.ops}
                    deliveredEmails={detail.delivered_emails}
                    sessionStatus={detail.session.status}
                    onEditEmail={handleEditEmail}
                  />
                  <HttpDiffView ops={detail.ops} />
                  {detail.ops.every((o) => !o.diff_json) && (
                    <div className="card">
                      <div className="card-body" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                        <Mail size={14} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
                        This Action PR contains only read-only (R0) inspection calls. Switch to <strong>Execution Plan</strong> to inspect full tool inputs/outputs.
                      </div>
                    </div>
                  )}
                </>
              )}

              {activeTab === 'plan' && (
                <ExecutionDagView ops={detail.ops} edges={detail.dag_edges} />
              )}

              {activeTab === 'occ' && (
                <OccSnapshotsView fingerprints={detail.occ_fingerprints} liveCheck={liveOccCheck} />
              )}

              {activeTab === 'audit' && <AuditTrailView events={detail.audit_events} />}
            </>
          )}
        </main>
      </div>

      {showMergeModal && detail && (
        <MergeConfirmModal
          detail={detail}
          busy={busy}
          onCancel={() => setShowMergeModal(false)}
          onConfirm={() => void executeMerge()}
        />
      )}

      {showTriggerModal && (
        <TriggerTicketModal
          busy={busy}
          onSubmit={handleTriggerTicket}
          onClose={() => setShowTriggerModal(false)}
        />
      )}

      {showGovernanceModal && (
        <GovernanceModal
          configSummary={configSummary}
          onClose={() => setShowGovernanceModal(false)}
        />
      )}

      {showShortcuts && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Keyboard Shortcuts">
          <div className="modal-card">
            <div className="modal-header">
              <span>Keyboard Shortcuts</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowShortcuts(false)}
              >
                <X size={13} />
              </button>
            </div>
            <div className="modal-body">
              <table className="data-table">
                <tbody>
                  <tr><td><code>j</code> / <code>k</code></td><td>Next / previous Action PR</td></tr>
                  <tr><td><code>/</code></td><td>Focus PR search box</td></tr>
                  <tr><td><code>1</code> – <code>4</code></td><td>Switch Diff / Plan / OCC / Audit tabs</td></tr>
                  <tr><td><code>c</code></td><td>Run non-mutating Live OCC Drift check</td></tr>
                  <tr><td><code>Ctrl / Cmd + Enter</code></td><td>Merge PR (or confirm modal)</td></tr>
                  <tr><td><code>Esc</code></td><td>Close modal</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
