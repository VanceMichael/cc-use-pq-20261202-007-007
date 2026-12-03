import { id } from '../domain/input.js';
import { canRead, findCase, ordinal, principal, requireCondition } from '../domain/model.js';
import type { State } from '../domain/model.js';
import type { Closeout } from '../domain/evidence.js';
import type { Correction } from '../domain/correction.js';
import { scopesOverlap } from '../domain/correction.js';
import { factBundle, reviewState } from '../workflow/corrections.js';
import { closeoutsFor, lifecycleFor, lifecycleRows, visits } from '../workflow/dossier.js';
import { fingerprint } from '../workflow/journal.js';

function correctionSummary(correction: Correction) {
  return {
    id: correction.id,
    case: correction.case,
    revision: correction.revision,
    kind: correction.kind,
    title: correction.title,
    reason: correction.reason,
    status: correction.status,
    actor: correction.actor,
    at: correction.at,
    items: correction.items,
    scope: correction.scope,
    requiredReviewers: correction.requiredReviewers,
    reviewState: reviewState(correction),
    reviews: correction.reviews,
    impact: correction.impact,
    suspendsCloseoutSeq: correction.suspendsCloseoutSeq ?? null,
    closeoutSeq: correction.closeoutSeq ?? null,
    issuedAt: correction.issuedAt ?? null,
    issuedBy: correction.issuedBy ?? null,
    rejectedAt: correction.rejectedAt ?? null,
    rejectedBy: correction.rejectedBy ?? null,
    rejectReason: correction.rejectReason ?? null,
    invalidatedReviews: correction.invalidatedReviews,
  };
}

function closeoutVersionView(state: State, closeout: Closeout) {
  const { evidence: _evidence, ...summary } = closeout;
  const life = lifecycleFor(state, closeout.case, closeout.seq);
  return {
    ...summary,
    status: life?.status ?? 'current',
    suspensionLog: life?.suspensionLog ?? [],
    suspendedAt: life?.suspendedAt ?? null,
    suspendedBy: life?.suspendedBy ?? null,
    suspensionReason: life?.suspensionReason ?? null,
    supersededAt: life?.supersededAt ?? null,
    supersededByCorrection: life?.supersededByCorrection ?? null,
  };
}

/** 调度员提交前核对的当时现场事实包 */
export function correctionFactsView(state: State, actor: string, caseRef: unknown) {
  const record = findCase(state, id(caseRef, 'case'));
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此踏勘申请', 403);
  const who = principal(state.catalog, actor);
  requireCondition(who.role === 'dispatcher' || record.request.owner === actor,
    'actor-not-allowed', '只有调度员或申请团队可核对勘误事实包', 403);
  const facts = factBundle(state, record);
  return {
    version: state.version,
    at: state.lastAt,
    case: record.request.id,
    revision: record.revision,
    factDigest: fingerprint(facts),
    lifecycle: lifecycleRows(state, record.request.id),
    facts,
  };
}

export function listCorrectionsView(state: State, actor: string, caseRef: unknown) {
  const record = findCase(state, id(caseRef, 'case'));
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此踏勘申请', 403);
  const items = state.corrections
    .filter(item => item.case === record.request.id)
    .sort((a, b) => a.at - b.at || ordinal(a.id, b.id))
    .map(correctionSummary);
  return { version: state.version, at: state.lastAt, case: record.request.id, items };
}

/** 管理人复核时看到的相关材料切片；调度员/申请人可看冻结事实全包 */
function reviewPack(state: State, correction: Correction) {
  const record = findCase(state, correction.case);
  const allVisits = visits(state, record);
  const visitIndices = new Set<number>();
  const observationIds = new Set<string>();
  for (const item of correction.items) {
    if (item.op === 'caption') {
      observationIds.add(item.observation);
      const observed = state.dossier.observations.find(o => o.id === item.observation);
      if (observed) visitIndices.add(observed.visit);
    } else if (item.op === 'attribute') {
      observationIds.add(item.observation);
      visitIndices.add(item.visit);
      const observed = state.dossier.observations.find(o => o.id === item.observation);
      if (observed) visitIndices.add(observed.visit);
    } else {
      visitIndices.add(item.visit);
    }
  }
  const observations = state.dossier.observations.filter(o =>
    o.case === correction.case &&
    (observationIds.has(o.id) || visitIndices.has(o.visit)));
  const ids = new Set(observations.map(o => o.id));
  const reviews = state.dossier.reviews.filter(row => ids.has(row.observation));
  const crossings = record.travel.crossings.filter(crossing => visitIndices.has(crossing.leg + 1));
  return {
    visits: allVisits.filter(visit => visitIndices.has(visit.index)),
    crossings,
    observations,
    reviews,
  };
}

export function correctionDetailView(state: State, actor: string, ref: unknown) {
  const correction = state.corrections.find(item => item.id === id(ref, 'correction'));
  requireCondition(correction, 'missing-correction', '找不到该交班勘误', 404);
  const record = findCase(state, correction.case);
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此勘误', 403);
  const who = principal(state.catalog, actor);
  const privileged = who.role === 'dispatcher' || record.request.owner === actor;
  const conflicts = state.corrections
    .filter(other => other.id !== correction.id && other.case === correction.case &&
      scopesOverlap(correction.scope, other.scope))
    .map(other => ({ id: other.id, kind: other.kind, status: other.status, title: other.title }));
  return {
    version: state.version,
    at: state.lastAt,
    correction: privileged ? correction : { ...correction, basis: undefined },
    reviewState: reviewState(correction),
    conflicts,
    reviewPack: privileged ? undefined : reviewPack(state, correction),
    canReview: correction.status === 'investigating' &&
      who.role === 'custodian' && correction.requiredReviewers.includes(actor),
  };
}

/** 旧摘要查档：各签发版本（含暂停/替代时间线）、全部勘误与勘误事件分别可查 */
export function caseArchiveView(state: State, actor: string, caseRef: unknown) {
  const record = findCase(state, id(caseRef, 'case'));
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此档案', 403);
  const closeouts = closeoutsFor(state, record.request.id)
    .map(closeout => closeoutVersionView(state, closeout));
  const corrections = state.corrections
    .filter(item => item.case === record.request.id)
    .sort((a, b) => a.at - b.at || ordinal(a.id, b.id))
    .map(correctionSummary);
  const correctionEvents = state.history
    .filter(line => line.case === record.request.id && line.type.startsWith('correction-'));
  return {
    version: state.version,
    at: state.lastAt,
    case: {
      id: record.request.id,
      owner: record.request.owner,
      phase: record.phase,
      revision: record.revision,
      milestones: record.request.milestones,
      planEnd: record.plan.end,
      finishedAt: record.travel.finishedAt ?? null,
    },
    closeouts,
    corrections,
    correctionEvents,
  };
}
