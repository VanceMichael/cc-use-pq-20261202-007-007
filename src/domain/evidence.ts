import { array, choose, fields, id, int, obj, string, unique } from './input.js';
import { requireCondition } from './model.js';
import type { SuspensionEntry } from './correction.js';

export type ObservationKind = 'condition' | 'access' | 'marker';
export type FindingSeverity = 'routine' | 'follow-up' | 'urgent';

export interface EvidenceRef {
  label: string;
  sha256: string;
  media: 'image' | 'note' | 'diagram';
}

export interface Observation {
  id: string;
  case: string;
  revision: number;
  post: string;
  visit: number;
  category: ObservationKind;
  severity: FindingSeverity;
  note: string;
  refs: EvidenceRef[];
  author: string;
  at: number;
}

export interface Review {
  observation: string;
  result: 'accept' | 'return';
  note: string;
  by: string;
  at: number;
  /** 该复核判断因哪一份交班勘误改变了到访或证据来源而失效（记录保留，不删除） */
  invalidatedBy?: string;
  /** 由哪一份已签发勘误的管理人复核转化而来 */
  correction?: string;
}

export type CloseoutStatus = 'current' | 'suspended' | 'superseded';

/** 某次签发时冻结的完整证据，使旧凭单在勘误之后仍可独立核验 */
export interface EvidenceBundle {
  visits: Array<{
    index: number;
    post: string;
    arrivedAt: number;
    reviewedBy: string[];
    voided?: boolean;
    amendedBy?: string;
  }>;
  data: Observation[];
  review: Review[];
}

/** 凭单版本的生命周期（暂停/恢复/替代），独立于不可变的签发摘要文档 */
export interface VoucherLifecycle {
  case: string;
  seq: number;
  status: CloseoutStatus;
  suspensionLog: SuspensionEntry[];
  suspendedAt?: number;
  suspendedBy?: string;
  suspensionReason?: string;
  supersededAt?: number;
  supersededByCorrection?: string;
}

export interface Closeout {
  /** 同一申请的签发版本序号，从 1 开始 */
  seq: number;
  case: string;
  revision: number;
  permit: string;
  parties: number;
  outcome: 'complete' | 'partial';
  visited: string[];
  openFindings: string[];
  observations: string[];
  reviewDigest: string;
  issueDigest: string;
  issuedAt: number;
  issuedBy: string;
  /** 截至本次再签发累计已成立的勘误编号 */
  corrections: string[];
  /** 直接产生本版本的勘误 */
  viaCorrection?: string;
  /** 签发当日冻结的材料 */
  evidence?: EvidenceBundle;
}

export interface Dossier {
  observations: Observation[];
  reviews: Review[];
  closeouts: Closeout[];
  lifecycle: VoucherLifecycle[];
}

function evidence(raw: unknown, path: string): EvidenceRef {
  const item = obj(raw, path);
  fields(item, ['label', 'sha256', 'media'], path);
  const digest = string(item.sha256, path + '.sha256', 64, 64);
  requireCondition(/^[a-f0-9]{64}$/.test(digest), 'invalid-digest', path + ' 未提供合格的材料指纹', 400);
  return {
    sha256: digest,
    label: string(item.label, path + '.label', 1, 100),
    media: choose(item.media, ['image', 'note', 'diagram'], path + '.media'),
  };
}

export function readObservation(raw: Record<string, unknown>, actor: string, at: number): Observation {
  fields(raw, ['case', 'revision', 'id', 'post', 'visit', 'category', 'severity', 'note', 'refs'], 'observation');
  return {
    id: id(raw.id, 'observation.id'),
    case: id(raw.case, 'observation.case'),
    revision: int(raw.revision, 'observation.revision', 1),
    post: id(raw.post, 'observation.post'),
    visit: int(raw.visit, 'observation.visit', 0, 360),
    category: choose(raw.category, ['condition', 'access', 'marker'], 'observation.category'),
    severity: choose(raw.severity, ['routine', 'follow-up', 'urgent'], 'observation.severity'),
    note: string(raw.note, 'observation.note', 3, 1500),
    refs: unique(array(raw.refs ?? [], 'observation.refs', 0, 12, evidence), item => item.sha256, 'observation.refs'),
    author: actor,
    at,
  };
}
