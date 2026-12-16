import { createHmac, timingSafeEqual } from 'node:crypto';
import type { KezarEngine } from './engine.js';
import { formatSlackPayload } from './notifier.js';
import { KezarError, type ActorIdentity, type KezarConfig } from './types.js';

const MAX_SLACK_TIMESTAMP_SKEW_SEC = 300; // 5 minutes

export function verifySlackSignature(
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  signingSecret: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!timestampHeader || !signatureHeader || !signingSecret) return false;
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > MAX_SLACK_TIMESTAMP_SKEW_SEC) {
    return false;
  }
  const baseString = `v0:${timestampHeader}:${rawBody}`;
  const expected = `v0=${createHmac('sha256', signingSecret).update(baseString, 'utf8').digest('hex')}`;
  const a = Buffer.from(signatureHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface SlackInteractionPayload {
  type?: string;
  user?: {
    id?: string;
    username?: string;
    name?: string;
  };
  actions?: Array<{
    action_id?: string;
    value?: string;
  }>;
  response_url?: string;
}

export function resolveSlackActor(
  slackUser: SlackInteractionPayload['user'],
  config: KezarConfig,
): ActorIdentity {
  const slackId = slackUser?.id?.trim() ?? '';
  const slackName = slackUser?.name?.trim() || slackUser?.username?.trim() || slackId || 'slack_user';

  if (config.team?.enabled) {
    const matched = config.team.reviewers.find(
      (r) =>
        (r.slack_user_id && r.slack_user_id === slackId) ||
        (slackUser?.username && r.email.toLowerCase().startsWith(`${slackUser.username.toLowerCase()}@`)),
    );
    if (!matched) {
      throw new KezarError(
        'SLACK_USER_UNMAPPED',
        `Slack user "${slackName}" (${slackId}) is not mapped to a Kezar reviewer in team.reviewers.`,
        403,
      );
    }
    return {
      type: 'human',
      id: matched.id,
      label: matched.name || matched.email,
      role: matched.role,
    };
  }

  return {
    type: 'human',
    id: `slack:${slackId || slackName}`,
    label: slackName,
    role: 'admin',
  };
}

export async function handleSlackInteraction(
  payload: SlackInteractionPayload,
  engine: KezarEngine,
  config: KezarConfig,
  uiUrl: string,
): Promise<Record<string, unknown>> {
  const action = payload.actions?.[0];
  if (!action?.action_id) {
    throw new KezarError('INVALID_SLACK_PAYLOAD', 'Missing Slack action_id.', 400);
  }
  const rawValue = action.value?.trim();
  if (!rawValue) {
    throw new KezarError('INVALID_SLACK_PAYLOAD', 'Missing session ID in action value.', 400);
  }
  const [sessionId, expectedPlanHash] = rawValue.includes('|')
    ? rawValue.split('|', 2)
    : [rawValue, undefined];

  const actor = resolveSlackActor(payload.user, config);
  const reviewUrl = `${uiUrl}/prs/${encodeURIComponent(sessionId)}`;

  try {
    let detail;
    if (action.action_id === 'kezar_approve') {
      detail = await engine.approve(sessionId, actor, expectedPlanHash);
    } else if (action.action_id === 'kezar_merge') {
      detail = await engine.merge(sessionId, actor, expectedPlanHash);
    } else if (action.action_id === 'kezar_reject') {
      detail = await engine.reject(sessionId, actor);
    } else {
      return { response_type: 'ephemeral', text: `Unhandled action: ${action.action_id}` };
    }

    const updatedMsg = formatSlackPayload(
      {
        type:
          detail.session.status === 'MERGED'
            ? 'session.merged'
            : detail.session.status === 'CONFLICT'
              ? 'session.conflict'
              : detail.session.status === 'REJECTED'
                ? 'session.rejected'
                : 'session.approved',
        session_id: sessionId,
        timestamp: new Date().toISOString(),
      },
      detail,
      reviewUrl,
      Boolean(config.notifications.interactive_actions),
    );

    const statusLine =
      detail.session.status === 'MERGED'
        ? `Merged by ${actor.label}.`
        : detail.session.status === 'REJECTED'
          ? `Rejected by ${actor.label}.`
          : detail.session.status === 'CONFLICT'
            ? `OCC Conflict detected — 0 writes committed. Open Review UI to inspect & rebase.`
            : `Approved by ${actor.label} (${detail.approvals.length}/${detail.required_approvals}).`;

    return {
      replace_original: true,
      ...updatedMsg,
      blocks: [
        ...((updatedMsg.blocks as Array<Record<string, unknown>>) ?? []),
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: statusLine }],
        },
      ],
    };
  } catch (err) {
    // If the PR was already resolved on the Dashboard (or another Slack click),
    // self-heal the stale Slack card in-place so the buttons disappear immediately.
    try {
      const current = engine.getSessionDetail(sessionId);
      if (current.session.status === 'MERGED' || current.session.status === 'REJECTED') {
        const updatedMsg = formatSlackPayload(
          {
            type: current.session.status === 'MERGED' ? 'session.merged' : 'session.rejected',
            session_id: sessionId,
            timestamp: new Date().toISOString(),
          },
          current,
          reviewUrl,
          false,
        );
        const byWho = current.session.resolved_by?.label
          ? ` by ${current.session.resolved_by.label}`
          : '';
        return {
          replace_original: true,
          ...updatedMsg,
          blocks: [
            ...((updatedMsg.blocks as Array<Record<string, unknown>>) ?? []),
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `Already ${current.session.status === 'MERGED' ? 'approved & executed' : 'declined'}${byWho} — no duplicate action taken.`,
                },
              ],
            },
          ],
        };
      }
    } catch {
      // ignore lookup failures and fall back to ephemeral message
    }
    const msg = err instanceof Error ? engine.scrub(err.message) : 'Action failed';
    return {
      response_type: 'ephemeral',
      replace_original: false,
      text: `Kezar: ${msg}`,
    };
  }
}
