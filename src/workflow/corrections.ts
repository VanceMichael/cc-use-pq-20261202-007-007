import { findCase, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, State } from '../domain/model.js';
import type {
  Correction, CorrectionDraft, CorrectionJudgment, CorrectionReview, FactBundle,
} from '../domain/correction.js';
import { correctionScope, scopesOverlap } from '../domain/correction.js';
import type { Closeout, EvidenceBundle, Observation, Review, VoucherLifecycle } from '../domain/evidence.js';
import { closeoutsFor, currentCloseout, lifecycleFor, lifecycleRows, latestCloseout, visits } from './dossier.js';
import { fingerprint, include, roleIs, send, verifyRevision } from './journal.js';

/** 汇总提交勘误时调度员可核对的现场事实（不含勘误流程本身） */
export function factBundle(state: State, record: Case): FactBundle {
  const observations = state.dossier.observations
    .filter(item => item.case === record.request.id && item.revision === record.revision)
    .map(item => structuredClone(item));
  const ids = new Set(observations.map(item => item.id));
  const reviews = state.dossier.reviews
    .filter(row => ids.has(row.observation))
    .map(row => structuredClone(row));
  return {
    case: record.request.id,
    revision: record.revision,
    visits: visits(state, record).map(item => ({
      index: item.index, post: item.post, arrivedAt: item.arrivedAt, reviewedBy: [...item.reviewedBy],
    })),
    crossings: structuredClone(record.travel.crossings),
    observations,
    reviews,
    closeouts: closeoutsFor(state, record.request.id).map(item => ({
      seq: item.seq,
      issueDigest: item.issueDigest,
      issuedAt: item.issuedAt, outcome: item.outcome, visited: [...item.visited],
    })),
  };
}

export function correctionFactDigest(state: State, record: Case): string {
  return fingerprint(factBundle(state, record));
}

export interface EffectiveBundle {
  visits: EvidenceBundle['visits'];
  data: Observation[];
  review: Review[];
}

function applyItems(data: Observation[], visitRows: EffectiveBundle['visits'],
  items: Correction['items'], correctionId: string) {
  for (const item of items) {
    if (item.op === 'caption') {
      const target = data.find(entry => entry.id === item.observation);
      if (!target) continue;
      if (item.field === 'note') {
        target.note = item.text;
      } else {
        const ref = target.refs.find(entry => entry.sha256 === item.ref);
        if (ref) ref.label = item.text;
      }
    } else if (item.op === 'attribute') {
      const target = data.find(entry => entry.id === item.observation);
      if (target) {
        target.visit = item.visit;
        target.post = item.post;
      }
    } else {
      const row = visitRows[item.visit];
      if (row) {
        row.voided = true;
        row.amendedBy = correctionId;
      }
    }
  }
}

/** 叠加所有已签发勘误后的有效证据；原始观察与通行证据始终不被改写 */
export function buildEffectiveBundle(state: State, record: Case): EffectiveBundle {
  const data = state.dossier.observations
    .filter(item => item.case === record.request.id && item.revision === record.revision)
    .map(item => structuredClone(item));
  const ids = new Set(data.map(item => item.id));
  const review = state.dossier.reviews
    .filter(row => ids.has(row.observation))
    .map(row => structuredClone(row));
  const visitRows: EffectiveBundle['visits'] = visits(state, record).map(item => ({
    index: item.index, post: item.post, arrivedAt: item.arrivedAt, reviewedBy: [...item.reviewedBy],
  }));
  const issued = state.corrections
    .filter(item => item.case === record.request.id && item.status === 'issued')
    .sort((a, b) => (a.issuedAt ?? a.at) - (b.issuedAt ?? b.at) || a.at - b.at || ordinal(a.id, b.id));
  for (const correction of issued) {
    applyItems(data, visitRows, correction.items, correction.id);
  }
  return { visits: visitRows, data, review };
}

/** 最近一份未被勘误失效的复核（数组顺序即追加顺序） */
export function latestEffectiveReviews(review: Review[]): Map<string, Review> {
  const latest = new Map<string, Review>();
  for (const row of review) {
    if (row.invalidatedBy) continue;
    latest.set(row.observation, row);
  }
  return latest;
}

/** 与 sealDossier 相同的签发门槛，作用于勘误后的有效事实 */
export function gateFailures(bundle: EffectiveBundle, record: Case) {
  const latest = latestEffectiveReviews(bundle.review);
  const covered = new Set(bundle.data
    .filter(item => latest.get(item.id)?.result === 'accept')
    .map(item => item.visit));
  const milestones = new Set(record.request.milestones);
  const missing = bundle.visits.filter(visit =>
    !visit.voided && milestones.has(visit.post) && !covered.has(visit.index));
  const open = bundle.data
    .filter(item => item.severity !== 'routine' && latest.get(item.id)?.result !== 'accept')
    .map(item => item.id)
    .sort(ordinal);
  const urgent = bundle.data
    .filter(item => item.severity === 'urgent' && latest.get(item.id)?.result !== 'accept')
    .map(item => item.id);
  return { missing, open, urgent };
}

function observationOf(state: State, record: Case, id: string): Observation | undefined {
  return state.dossier.observations.find(item =>
    item.id === id && item.case === record.request.id && item.revision === record.revision);
}

function judgmentsFor(state: State, record: Case, draft: CorrectionDraft): CorrectionJudgment[] {
  const rows = visits(state, record);
  const judgments: CorrectionJudgment[] = [];
  const seen = new Set<string>();
  const add = (judgment: CorrectionJudgment) => {
    if (seen.has(judgment.key)) return;
    seen.add(judgment.key);
    judgments.push(judgment);
  };
  for (const item of draft.items) {
    if (item.op === 'caption') {
      const observed = observationOf(state, record, item.observation)!;
      const row = rows[observed.visit];
      add({ key: `observation:${observed.id}`, kind: 'observation', observation: observed.id,
        visit: observed.visit, custodians: [...row.reviewedBy] });
    } else if (item.op === 'attribute') {
      const row = rows[item.visit];
      add({ key: `observation:${item.observation}`, kind: 'observation', observation: item.observation,
        visit: item.visit, custodians: [...row.reviewedBy] });
    } else {
      const row = rows[item.visit];
      add({ key: `visit:${item.visit}`, kind: 'visit', visit: item.visit, custodians: [...row.reviewedBy] });
    }
  }
  return judgments;
}

export function reviewState(correction: Correction) {
  const latest = new Map<string, CorrectionReview>();
  for (const row of correction.reviews) latest.set(row.by, row);
  return correction.requiredReviewers.map(who => {
    const row = latest.get(who);
    return { custodian: who, result: row?.result ?? null, at: row?.at ?? null };
  });
}

export function correctionReady(correction: Correction): boolean {
  const latest = new Map<string, CorrectionReview>();
  for (const row of correction.reviews) latest.set(row.by, row);
  return correction.requiredReviewers.every(who => latest.get(who)?.result === 'accept');
}

/** 调度员提交交班勘误：核对事实指纹、冻结事实包、计算真实负责复核人与暂停影响 */
export function submitCorrection(state: State, actor: string, draft: CorrectionDraft): Correction {
  roleIs(state, actor, 'dispatcher');
  const record = findCase(state, draft.case);
  verifyRevision(record, draft.revision);
  requireCondition(closeoutsFor(state, record.request.id).length > 0,
    'no-handover', '交班凭单尚未签发，没有可办理的交班勘误', 409);
  requireCondition(!state.corrections.some(item => item.id === draft.id),
    'duplicate-correction', '勘误编号已使用', 409);

  const bundle = factBundle(state, record);
  requireCondition(fingerprint(bundle) === draft.factDigest,
    'correction-facts-changed', '提交的事实指纹与台账当时可取得的现场事实不一致，请重新核对事实包', 409);

  const rows = visits(state, record);
  for (const item of draft.items) {
    if (item.op === 'caption' || item.op === 'attribute') {
      const observed = observationOf(state, record, item.observation);
      requireCondition(observed, 'missing-observation', '勘误指向的现场观察不存在：' + item.observation, 404);
      if (item.op === 'caption' && item.field === 'label') {
        requireCondition(observed.refs.some(ref => ref.sha256 === item.ref),
          'missing-evidence-ref', '该观察下没有对应指纹的照片材料', 404);
      }
      if (item.op === 'attribute') {
        const target = rows[item.visit];
        requireCondition(target && target.post === item.post,
          'unvisited-post', '归属目标必须是实际到访的站点及序号', 409);
        requireCondition(observed.visit !== item.visit || observed.post !== item.post,
          'correction-noop', '该材料已归属在此到访上，无需重复更正', 409);
      }
    } else {
      requireCondition(Boolean(rows[item.visit]), 'missing-visit', '勘误指向的实际到访序号不存在', 404);
    }
  }

  const scope = correctionScope(draft.items,
    id => observationOf(state, record, id)?.visit);
  const judgments = judgmentsFor(state, record, draft);
  const requiredReviewers = [...new Set(judgments.flatMap(judgment => judgment.custodians))].sort(ordinal);

  // 预判该勘误成立后是否动摇已签发结论（旧复核在新判断下视为失效、新复核尚未办理）
  const proposed = buildEffectiveBundle(state, record);
  applyItems(proposed.data, proposed.visits, draft.items, draft.id);
  const simulatedReview = proposed.review.map(row => ({ ...row }));
  for (const item of draft.items) {
    if (item.op === 'attribute') {
      for (const row of simulatedReview) {
        if (row.observation === item.observation) row.invalidatedBy = draft.id;
      }
    } else if (item.op === 'visit') {
      const atVisit = new Set(proposed.data.filter(o => o.visit === item.visit).map(o => o.id));
      for (const row of simulatedReview) {
        if (atVisit.has(row.observation)) row.invalidatedBy = draft.id;
      }
    }
  }
  const failures = gateFailures({ visits: proposed.visits, data: proposed.data, review: simulatedReview }, record);
  const impact = {
    losesMilestoneSupport: failures.missing.map(visit => `${visit.post}#${visit.index}`),
    urgentReopened: failures.urgent,
  };

  const correction: Correction = {
    id: draft.id,
    case: record.request.id,
    revision: record.revision,
    kind: draft.kind,
    title: draft.title,
    reason: draft.reason,
    items: draft.items,
    actor,
    at: state.lastAt,
    status: 'investigating',
    factDigest: draft.factDigest,
    basis: bundle,
    scope,
    judgments,
    requiredReviewers,
    reviews: [],
    impact,
    invalidatedReviews: [],
  };

  if (impact.losesMilestoneSupport.length || impact.urgentReopened.length) {
    const heldCloseout = currentCloseout(state, record.request.id) ?? latestCloseout(state, record.request.id);
    if (heldCloseout) {
      correction.suspendsCloseoutSeq = heldCloseout.seq;
      const life = lifecycleFor(state, record.request.id, heldCloseout.seq);
      if (life) {
        life.suspensionLog.push({
          at: state.lastAt, by: actor, correction: correction.id, reason: correction.title,
        });
        if (life.status === 'current') {
          life.status = 'suspended';
          life.suspendedAt = state.lastAt;
          life.suspendedBy = actor;
          life.suspensionReason = correction.title;
        }
      }
    }
  }

  state.corrections.push(correction);
  include(state, actor, 'correction-submitted', {
    id: correction.id, kind: correction.kind, title: correction.title,
    itemCount: correction.items.length, impact,
    suspendsCloseoutSeq: correction.suspendsCloseoutSeq ?? null,
  }, record);
  for (const who of requiredReviewers) {
    send(state, who, record, 'errata-review-requested', correction.id + ' ' + correction.kind);
  }
  send(state, record.request.owner, record, 'errata-submitted', correction.id + ' ' + correction.kind);
  return correction;
}

/** 真实负责管理人对勘误本身办理复核；旧复核人不在新到访责任范围内时会被拒绝 */
export function reviewCorrection(state: State, actor: string, id: string,
  result: CorrectionReview['result'], note: string): Correction {
  const correction = state.corrections.find(item => item.id === id);
  requireCondition(correction, 'missing-correction', '找不到该交班勘误', 404);
  const record = findCase(state, correction.case);
  requireCondition(correction.status === 'investigating',
    'correction-closed', '该勘误已签发或驳回，不能继续复核', 409);
  requireCondition(principal(state.catalog, actor).role === 'custodian' &&
    correction.requiredReviewers.includes(actor),
    'actor-not-allowed', '只能由该更正所涉到访的真实负责管理人复核此勘误', 403);
  correction.reviews.push({ result, note, by: actor, at: state.lastAt });
  include(state, actor, 'correction-reviewed', { correction: id, result }, record);
  send(state, correction.actor, record, 'errata-review', `${id} ${result} by ${actor}`);
  send(state, record.request.owner, record, 'errata-review', `${id} ${result}`);
  return correction;
}

function invalidateScopedReviews(state: State, correction: Correction) {
  const record = findCase(state, correction.case);
  for (const item of correction.items) {
    if (item.op === 'attribute') {
      for (const row of state.dossier.reviews) {
        if (row.observation !== item.observation || row.invalidatedBy) continue;
        row.invalidatedBy = correction.id;
        correction.invalidatedReviews.push({ observation: row.observation, by: row.by, at: row.at, correction: correction.id });
      }
    } else if (item.op === 'visit') {
      const ids = new Set(state.dossier.observations
        .filter(o => o.case === correction.case && o.revision === record.revision && o.visit === item.visit)
        .map(o => o.id));
      for (const row of state.dossier.reviews) {
        if (!ids.has(row.observation) || row.invalidatedBy) continue;
        row.invalidatedBy = correction.id;
        correction.invalidatedReviews.push({ observation: row.observation, by: row.by, at: row.at, correction: correction.id });
      }
    }
  }
}

/** 调度员签发一份已复核勘误：冲突范围排他，成立后产生新版本凭单并保留全部历史 */
export function issueCorrection(state: State, actor: string, caseId: string, revision: number,
  correctionId: string): { correction: Correction; closeout: Closeout; lifecycle: VoucherLifecycle } {
  roleIs(state, actor, 'dispatcher');
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  const correction = state.corrections.find(item => item.id === correctionId);
  requireCondition(correction && correction.case === caseId,
    'missing-correction', '找不到该申请下的交班勘误', 404);
  requireCondition(correction.status === 'investigating',
    'correction-closed', '该勘误已签发或驳回', 409);
  const latestReview = new Map<string, CorrectionReview>();
  for (const row of correction.reviews) latestReview.set(row.by, row);
  for (const who of correction.requiredReviewers) {
    const last = latestReview.get(who);
    requireCondition(last?.result === 'accept', 'correction-review-pending',
      `勘误 ${correction.id} 尚需真实负责管理人 ${who} 复核接受`, 409);
  }
  for (const other of state.corrections) {
    if (other.id === correction.id || other.case !== caseId || other.status !== 'issued') continue;
    requireCondition(!scopesOverlap(correction.scope, other.scope), 'correction-conflict',
      `勘误 ${other.id} 已就重叠的观察或同一次到访签发；同一事实范围最终只能采用一套成立事实`, 409);
  }

  invalidateScopedReviews(state, correction);
  // 把管理人对勘误的接受转化为更正后判断上的观察复核（追加，不覆盖旧记录）
  for (const judgment of correction.judgments) {
    if (judgment.kind !== 'observation' || !judgment.observation) continue;
    const accepted = [...correction.reviews].reverse()
      .find(row => row.result === 'accept' && judgment.custodians.includes(row.by));
    requireCondition(accepted, 'correction-review-pending',
      `判断 ${judgment.key} 缺少负责管理人的接受复核`, 409);
    state.dossier.reviews.push({
      observation: judgment.observation,
      result: 'accept',
      note: `交班勘误 ${correction.id} 复核确认：${accepted.note}`,
      by: accepted.by,
      at: state.lastAt,
      correction: correction.id,
    });
  }

  correction.status = 'issued';
  correction.issuedAt = state.lastAt;
  correction.issuedBy = actor;

  const bundle = buildEffectiveBundle(state, record);
  const failures = gateFailures(bundle, record);
  requireCondition(!failures.missing.length && !failures.urgent.length, 'correction-not-resolved',
    '勘误后的事实仍不满足签发条件：' +
      (failures.missing.length ? '经停点缺少复核材料 ' + failures.missing.map(v => v.post).join('、') + '；' : '') +
      (failures.urgent.length ? '紧急观察待核对 ' + failures.urgent.join('、') : ''), 409);
  const latest = latestEffectiveReviews(bundle.review);
  const openFindings = bundle.data
    .filter(item => item.severity !== 'routine' && latest.get(item.id)?.result !== 'accept')
    .map(item => item.id)
    .sort(ordinal);

  const versions = closeoutsFor(state, caseId);
  const seq = versions.length ? Math.max(...versions.map(item => item.seq)) + 1 : 1;
  const appliedIds = state.corrections
    .filter(item => item.case === caseId && item.status === 'issued')
    .map(item => item.id)
    .sort(ordinal);
  const evidence: EvidenceBundle = structuredClone(bundle);
  const claims: Omit<Closeout, 'issueDigest'> = {
    seq,
    case: caseId,
    revision: record.revision,
    permit: record.receipt?.digest ?? '',
    parties: record.request.party,
    outcome: record.phase === 'completed' ? 'complete' : 'partial',
    visited: bundle.visits.filter(visit => !visit.voided).map(visit => visit.post),
    openFindings,
    observations: bundle.data.map(item => item.id).sort(ordinal),
    reviewDigest: fingerprint({ visits: bundle.visits, data: bundle.data, review: bundle.review }),
    issuedAt: state.lastAt,
    issuedBy: actor,
    corrections: appliedIds,
    viaCorrection: correction.id,
    evidence,
  };
  const closeout: Closeout = { ...claims, issueDigest: fingerprint(claims) };
  state.dossier.closeouts.push(closeout);

  const lifecycle: VoucherLifecycle = { case: caseId, seq, status: 'current', suspensionLog: [] };
  state.dossier.lifecycle.push(lifecycle);
  const previousLife = lifecycleRows(state, caseId)
    .filter(row => row.seq < seq)
    .sort((a, b) => b.seq - a.seq)[0];
  if (previousLife) {
    previousLife.status = 'superseded';
    previousLife.supersededAt = state.lastAt;
    previousLife.supersededByCorrection = correction.id;
  }
  correction.closeoutSeq = seq;

  include(state, actor, 'correction-issued', {
    id: correction.id, seq, digest: closeout.issueDigest, corrections: appliedIds,
  }, record);
  broadcastCorrection(state, record, 'correction-issued', `${correction.id} -> v${seq} ${closeout.issueDigest}`);
  send(state, record.request.owner, record, 'field-closeout', closeout.issueDigest);
  return { correction, closeout, lifecycle };
}

function broadcastCorrection(state: State, record: Case, kind: string, detail: string) {
  const escort = state.catalog.escorts.find(item => item.id === record.plan.escort);
  const recipients = [...new Set([
    record.request.owner, ...record.requiredConfirmers, ...escort?.principals ?? [],
    ...state.corrections.filter(c => c.case === record.request.id).flatMap(c => c.requiredReviewers),
  ])].sort(ordinal);
  for (const recipient of recipients) send(state, recipient, record, kind, detail);
}

/** 调度员驳回/关闭一份勘误；若它是唯一暂停原因，原凭单恢复为当前有效（暂停史保留） */
export function rejectCorrection(state: State, actor: string, id: string, reason: string): Correction {
  roleIs(state, actor, 'dispatcher');
  const correction = state.corrections.find(item => item.id === id);
  requireCondition(correction, 'missing-correction', '找不到该交班勘误', 404);
  const record = findCase(state, correction.case);
  requireCondition(correction.status === 'investigating',
    'correction-closed', '该勘误已签发或驳回', 409);
  correction.status = 'rejected';
  correction.rejectedAt = state.lastAt;
  correction.rejectedBy = actor;
  correction.rejectReason = reason;

  let restored = false;
  if (correction.suspendsCloseoutSeq !== undefined) {
    const life = lifecycleFor(state, correction.case, correction.suspendsCloseoutSeq);
    if (life) {
      for (const entry of life.suspensionLog) {
        if (entry.correction === correction.id && entry.resolvedAt === undefined) {
          entry.resolvedAt = state.lastAt;
        }
      }
      const stillHeld = state.corrections.some(other =>
        other.id !== correction.id && other.status === 'investigating' &&
        other.suspendsCloseoutSeq === life.seq);
      if (life.status === 'suspended' && !stillHeld) {
        life.status = 'current';
        delete life.suspendedAt;
        delete life.suspendedBy;
        delete life.suspensionReason;
        restored = true;
      }
    }
  }

  include(state, actor, 'correction-rejected', { id, reason, restored }, record);
  for (const who of correction.requiredReviewers) {
    send(state, who, record, 'errata-rejected', `${id} ${reason}`);
  }
  send(state, record.request.owner, record, 'errata-rejected', `${id} ${reason}`);
  return correction;
}
