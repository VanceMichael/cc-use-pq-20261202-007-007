import { array, choose, fields, id, int, string } from './input.js';
import { requireCondition } from './model.js';
import type { Crossing } from './model.js';
import type { Observation, Review } from './evidence.js';

/**
 * 交班勘误的三类可办理事项：
 * - caption：只改照片说明（文字），材料指纹、归属到访与复核判断不变；
 * - attribution：改实际材料归属（观察改挂到另一次真实到访），旧复核判断随之失效；
 * - visit：实际到访记录本身需要更正（如误登记的到访作废），通行证据仍保留。
 */
export type CorrectionKind = 'caption' | 'attribution' | 'visit';
export type CorrectionStatus = 'investigating' | 'issued' | 'rejected';
export type CorrectionVerdict = 'accept' | 'return';

export interface CaptionItem {
  op: 'caption';
  observation: string;
  field: 'note' | 'label';
  /** field === 'label' 时指定要改说明的材料指纹 */
  ref?: string;
  text: string;
}

export interface AttributionItem {
  op: 'attribute';
  observation: string;
  /** 更正后归属的到访序号（来自实际通行派生的 visits） */
  visit: number;
  post: string;
}

export interface VisitCorrectionItem {
  op: 'visit';
  visit: number;
  /** 目前支持把误登记的到访记录标记为不成立；原始 crossing 永不删除 */
  action: 'void';
  note: string;
}

export type CorrectionItem = CaptionItem | AttributionItem | VisitCorrectionItem;

export interface CorrectionReview {
  result: CorrectionVerdict;
  note: string;
  by: string;
  at: number;
}

/** 勘误中每一项判断对应的真实负责管理人范围 */
export interface CorrectionJudgment {
  key: string;
  kind: 'observation' | 'visit';
  observation?: string;
  visit: number;
  custodians: string[];
}

export interface SuspensionEntry {
  at: number;
  by: string;
  correction: string;
  reason: string;
  resolvedAt?: number;
}

export interface CorrectionScope {
  observations: string[];
  visits: number[];
}

/** 提交勘误时冻结的当时可取得现场事实 */
export interface FactBundle {
  case: string;
  revision: number;
  visits: Array<{ index: number; post: string; arrivedAt: number; reviewedBy: string[] }>;
  crossings: Crossing[];
  observations: Observation[];
  reviews: Review[];
  closeouts: Array<{
    seq: number;
    issueDigest: string;
    issuedAt: number;
    outcome: string;
    visited: string[];
  }>;
}

export interface InvalidatedReviewRecord {
  observation: string;
  by: string;
  at: number;
  correction: string;
}

export interface CorrectionImpact {
  /** 失去已复核支持的经停点，形如 Stone#1 */
  losesMilestoneSupport: string[];
  /** 回到待核对的紧急观察编号 */
  urgentReopened: string[];
}

export interface Correction {
  id: string;
  case: string;
  revision: number;
  kind: CorrectionKind;
  title: string;
  reason: string;
  items: CorrectionItem[];
  actor: string;
  at: number;
  status: CorrectionStatus;
  factDigest: string;
  basis: FactBundle;
  scope: CorrectionScope;
  judgments: CorrectionJudgment[];
  requiredReviewers: string[];
  reviews: CorrectionReview[];
  impact: CorrectionImpact;
  /** 该勘误提交时把哪个签发版本暂停了 */
  suspendsCloseoutSeq?: number;
  invalidatedReviews: InvalidatedReviewRecord[];
  issuedAt?: number;
  issuedBy?: string;
  closeoutSeq?: number;
  rejectedAt?: number;
  rejectedBy?: string;
  rejectReason?: string;
}

const kinds: CorrectionKind[] = ['caption', 'attribution', 'visit'];

function captionItem(raw: unknown, path: string): CaptionItem {
  const data = raw as Record<string, unknown>;
  fields(data, ['op', 'observation', 'field', 'text', 'ref'], path);
  const field = choose(data.field, ['note', 'label'] as const, path + '.field');
  const observation = id(data.observation, path + '.observation');
  if (field === 'note') {
    requireCondition(data.ref === undefined, 'invalid-field', path + ' 修改观察说明时不能指定材料指纹', 400);
    return { op: 'caption', observation, field, text: string(data.text, path + '.text', 3, 1500) };
  }
  const ref = string(data.ref, path + '.ref', 64, 64);
  requireCondition(/^[a-f0-9]{64}$/.test(ref), 'invalid-digest', path + '.ref 未提供合格的材料指纹', 400);
  return { op: 'caption', observation, field, ref, text: string(data.text, path + '.text', 1, 100) };
}

function attributionItem(raw: unknown, path: string): AttributionItem {
  const data = raw as Record<string, unknown>;
  fields(data, ['op', 'observation', 'visit', 'post'], path);
  return {
    op: 'attribute',
    observation: id(data.observation, path + '.observation'),
    visit: int(data.visit, path + '.visit', 0, 360),
    post: id(data.post, path + '.post'),
  };
}

function visitItem(raw: unknown, path: string): VisitCorrectionItem {
  const data = raw as Record<string, unknown>;
  fields(data, ['op', 'visit', 'action', 'note'], path);
  choose(data.action, ['void'] as const, path + '.action');
  return {
    op: 'visit',
    visit: int(data.visit, path + '.visit', 0, 360),
    action: 'void',
    note: string(data.note, path + '.note', 3, 1500),
  };
}

export interface CorrectionDraft {
  case: string;
  revision: number;
  id: string;
  kind: CorrectionKind;
  title: string;
  reason: string;
  factDigest: string;
  items: CorrectionItem[];
}

export function readCorrectionDraft(data: Record<string, unknown>): CorrectionDraft {
  fields(data, ['case', 'revision', 'id', 'kind', 'title', 'reason', 'factDigest', 'items'], 'input');
  const caseId = id(data.case, 'input.case');
  const revision = int(data.revision, 'input.revision', 1);
  const kind = choose(data.kind, kinds, 'input.kind');
  const factDigest = string(data.factDigest, 'input.factDigest', 64, 64);
  requireCondition(/^[0-9a-f]{64}$/.test(factDigest), 'invalid-digest', '勘误须携带调度员核对的现场事实指纹', 400);
  const itemOps = ['caption', 'attribute', 'visit'] as const;
  const kindOfOp: Record<(typeof itemOps)[number], CorrectionKind> = {
    caption: 'caption', attribute: 'attribution', visit: 'visit',
  };
  const items = array(data.items, 'input.items', 1, 20, (raw, path) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const op = choose(item.op, itemOps, path + '.op');
    requireCondition(kindOfOp[op] === kind, 'correction-kind-mismatch',
      '一份勘误只能属于一类：' + kind + ' 勘误不能混入 ' + op + ' 事项', 400);
    if (kind === 'caption') return captionItem(raw, path) as CorrectionItem;
    if (kind === 'attribution') return attributionItem(raw, path) as CorrectionItem;
    return visitItem(raw, path) as CorrectionItem;
  });
  const keys = new Set<string>();
  for (const item of items) {
    const key = item.op === 'caption'
      ? `caption:${item.observation}:${item.field}${item.field === 'label' ? ':' + item.ref : ''}`
      : item.op === 'attribute' ? `attribute:${item.observation}` : `visit:${item.visit}`;
    requireCondition(!keys.has(key), 'duplicate-item', '勘误事项重复：' + key, 400);
    keys.add(key);
  }
  return {
    case: caseId,
    revision,
    id: id(data.id, 'input.id'),
    kind,
    title: string(data.title, 'input.title', 1, 120),
    reason: string(data.reason, 'input.reason', 3, 1500),
    factDigest,
    items,
  };
}

export function correctionScope(items: CorrectionItem[], currentVisitOf: (observation: string) => number | undefined): CorrectionScope {
  const observations = new Set<string>();
  const visits = new Set<number>();
  for (const item of items) {
    if (item.op === 'caption') {
      observations.add(item.observation);
    } else if (item.op === 'attribute') {
      observations.add(item.observation);
      const current = currentVisitOf(item.observation);
      if (current !== undefined) visits.add(current);
      visits.add(item.visit);
    } else {
      visits.add(item.visit);
    }
  }
  return {
    observations: [...observations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    visits: [...visits].sort((a, b) => a - b),
  };
}

export function scopesOverlap(a: CorrectionScope, b: CorrectionScope): boolean {
  return a.observations.some(id => b.observations.includes(id)) ||
    a.visits.some(visit => b.visits.includes(visit));
}
