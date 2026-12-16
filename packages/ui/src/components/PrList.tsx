import React from 'react';
import { Search } from 'lucide-react';
import type { SessionSummary } from '@kezar/core';
import { formatCents, formatRelativeTime, humanStatusLabel, statusPillClass } from './shared.js';

export type PrFilterTab = 'ALL' | 'REVIEW' | 'CONFLICT' | 'BLOCKED' | 'MERGED';

interface PrListProps {
  sessions: SessionSummary[];
  selectedId: string | null;
  searchQuery: string;
  filterTab: PrFilterTab;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onSearchChange: (q: string) => void;
  onFilterChange: (tab: PrFilterTab) => void;
  onSelect: (id: string) => void;
}

export function matchesFilter(s: SessionSummary, tab: PrFilterTab): boolean {
  switch (tab) {
    case 'REVIEW':
      return s.status === 'READY_FOR_REVIEW' || s.status === 'AUTO_APPROVED' || s.status === 'OPEN';
    case 'CONFLICT':
      return s.status === 'CONFLICT' || s.status === 'PARTIAL_FAILURE';
    case 'BLOCKED':
      return s.status === 'BLOCKED_BY_POLICY' || s.status === 'REJECTED' || s.status === 'ROLLED_BACK';
    case 'MERGED':
      return s.status === 'MERGED';
    default:
      return true;
  }
}

export function filterSessions(
  sessions: SessionSummary[],
  tab: PrFilterTab,
  searchQuery: string,
): SessionSummary[] {
  const q = searchQuery.trim().toLowerCase();
  return sessions.filter((s) => {
    if (!matchesFilter(s, tab)) return false;
    if (!q) return true;
    return (
      s.title.toLowerCase().includes(q) ||
      s.id.toLowerCase().includes(q) ||
      (s.summary ?? '').toLowerCase().includes(q)
    );
  });
}

export const PrList: React.FC<PrListProps> = ({
  sessions,
  selectedId,
  searchQuery,
  filterTab,
  searchInputRef,
  onSearchChange,
  onFilterChange,
  onSelect,
}) => {
  const filtered = filterSessions(sessions, filterTab, searchQuery);

  const tabs: Array<{ id: PrFilterTab; label: string; count: number }> = [
    { id: 'ALL', label: 'All', count: sessions.length },
    { id: 'REVIEW', label: 'Review', count: sessions.filter((s) => matchesFilter(s, 'REVIEW')).length },
    { id: 'CONFLICT', label: 'Conflict', count: sessions.filter((s) => matchesFilter(s, 'CONFLICT')).length },
    { id: 'BLOCKED', label: 'Blocked', count: sessions.filter((s) => matchesFilter(s, 'BLOCKED')).length },
    { id: 'MERGED', label: 'Merged', count: sessions.filter((s) => matchesFilter(s, 'MERGED')).length },
  ];

  return (
    <aside className="sidebar" aria-label="Action PR Queue">
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <span>Approval Queue</span>
          <span className="tabular">{filtered.length}</span>
        </div>

        <div className="search-box">
          <Search size={13} className="search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search PRs..."
            aria-label="Search Action PRs"
            className="search-input"
          />
          <span className="kbd-hint">/</span>
        </div>

        <div className="filter-pills" role="tablist" aria-label="Filter PRs by status">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={filterTab === t.id}
              className={`filter-pill ${filterTab === t.id ? 'active' : ''}`}
              onClick={() => onFilterChange(t.id)}
            >
              {t.label} <span className="tabular">{t.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="pr-list">
        {filtered.length === 0 ? (
          <div style={{ padding: 20, color: 'var(--text-dim)', fontSize: 12 }}>
            {sessions.length === 0
              ? 'No Action PRs yet. Connect an agent or run pnpm demo -- --keep-alive.'
              : 'No Action PRs match your filter.'}
          </div>
        ) : (
          filtered.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={s.id === selectedId ? 'true' : undefined}
              className={`pr-item ${s.id === selectedId ? 'active' : ''}`}
              onClick={() => onSelect(s.id)}
            >
              <div className="pr-item-top">
                <div className="pr-item-title">{s.title}</div>
                <span className="pr-item-time">{formatRelativeTime(s.updated_at)}</span>
              </div>
              <div className="pr-item-meta">
                <span className={`chip ${statusPillClass(s.status)}`}>{humanStatusLabel(s.status)}</span>
                {s.stripe_net_delta_cents !== 0 && (
                  <span className="tabular" style={{ fontWeight: 500 }}>
                    {formatCents(s.stripe_net_delta_cents)}
                  </span>
                )}
                {s.email_count > 0 && (
                  <span className="tabular">
                    {s.email_count} email{s.email_count === 1 ? '' : 's'}
                  </span>
                )}
              </div>
            </button>
          ))
        )}
      </div>
    </aside>
  );
};
