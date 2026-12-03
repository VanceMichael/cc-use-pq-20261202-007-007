import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { Ledger } from '../src/service/ledger.js';
import { surveyServer } from '../src/service/http.js';
import { portableCloseout, verifyCompletion } from '../src/service/evidence-export.js';
import { personalInbox } from '../src/service/views.js';
import {
  caseArchiveView, correctionDetailView, correctionFactsView, listCorrectionsView,
} from '../src/service/correction-views.js';
import type { Correction } from '../src/domain/correction.js';
import type { Closeout } from '../src/domain/evidence.js';
import {
  catalog, command, correctionCatalog, doubleRequest, expectCode, hexDigest, hold, issue, request, travel,
} from './support.js';

const H = hexDigest;

interface DoubleContext {
  ledger: Ledger;
  base: { case: string; revision: number };
}

/** 构造“同一站点两次到访、分别由 KeeperA / KeeperC 路段进入”的已封存交班 */
function setupDouble(ledger: Ledger): DoubleContext {
  const held = hold(ledger, doubleRequest(), 'CrewA', 1);
  assert.deepEqual(held.plan.legs.map(leg => leg.reach),
    ['Main', 'BankLoop', 'Alternate', 'SillGuide', 'StoneBank']);
  assert.deepEqual(held.requiredConfirmers, ['KeeperA', 'KeeperB', 'KeeperC']);
  const issued = issue(ledger, held, 2);
  const finished = travel(ledger, issued);
  assert.equal(finished.phase, 'completed');
  const base = { case: 'Double', revision: 1 };
  const observations = [
    { key: 'obs-gate', input: {
      id: 'GatePhoto', post: 'Gate', visit: 0, category: 'marker' as const, severity: 'routine' as const,
      note: '东闸入口标识照片', refs: [{ media: 'image' as const, sha256: H('e'), label: '东闸标识' }] } },
    { key: 'obs-album', input: {
      id: 'StoneAlbum', post: 'Stone', visit: 1, category: 'condition' as const, severity: 'urgent' as const,
      note: '石碑平台两张照片，拍摄方向对应二次经过',
      refs: [{ media: 'image' as const, sha256: H('1'), label: '石碑照片甲' },
        { media: 'image' as const, sha256: H('2'), label: '石碑照片乙' }] } },
    { key: 'obs-bypass', input: {
      id: 'BypassMark', post: 'Bypass', visit: 3, category: 'marker' as const, severity: 'routine' as const,
      note: '旧堤回车点标记', refs: [{ media: 'image' as const, sha256: H('b'), label: '回车点' }] } },
    { key: 'obs-second', input: {
      id: 'StoneSecond', post: 'Stone', visit: 4, category: 'marker' as const, severity: 'routine' as const,
      note: '二次经过石碑时的界石方向记录', refs: [{ media: 'image' as const, sha256: H('c'), label: '二次石碑' }] } },
  ];
  for (const row of observations) {
    command(ledger, 'observe', 'CrewA', row.key, 61, { ...base, ...row.input });
  }
  command(ledger, 'review', 'KeeperA', 'rev-gate', 62,
    { observation: 'GatePhoto', result: 'accept', note: '入口标识核对无误' });
  command(ledger, 'review', 'KeeperA', 'rev-album', 62,
    { observation: 'StoneAlbum', result: 'accept', note: '第一次石碑到访的照片说明与现场一致' });
  command(ledger, 'review', 'KeeperC', 'rev-bypass', 62,
    { observation: 'BypassMark', result: 'accept', note: '回车点材料属实' });
  command(ledger, 'review', 'KeeperC', 'rev-second', 62,
    { observation: 'StoneSecond', result: 'accept', note: '二次石碑方向记录属实' });
  const sealed = command(ledger, 'seal', 'Dispatch', 'seal-double', 63, base).response.result as Closeout;
  assert.equal(sealed.seq, 1);
  assert.equal(ledger.snapshot().dossier.lifecycle[0].status, 'current');
  assert.deepEqual(sealed.visited, ['Gate', 'Stone', 'Gate', 'Bypass', 'Stone', 'Bank']);
  const certificate = portableCloseout(ledger.snapshot(), 'CrewA', 'Double', 1);
  assert.ok(verifyCompletion(certificate).valid);
  return { ledger, base };
}

function factsDigest(ledger: Ledger) {
  return correctionFactsView(ledger.snapshot(), 'Dispatch', 'Double').factDigest;
}

test('三类勘误可区分办理：归属更正暂停旧凭单、按真实责任管理人复核、补料后再签发并保留全部版本', () => {
  const ledger = new Ledger(':memory:', correctionCatalog());
  try {
    const { base } = setupDouble(ledger);

    // 调度员提交前核对当时现场事实包
    const facts = correctionFactsView(ledger.snapshot(), 'Dispatch', 'Double');
    assert.match(facts.factDigest, /^[a-f0-9]{64}$/);
    assert.equal(facts.facts.visits.length, 6);
    assert.equal(facts.facts.crossings.length, 5);
    assert.equal(facts.facts.observations.length, 4);
    assert.equal(facts.facts.closeouts[0].seq, 1);

    // 事实指纹不匹配不得提交
    expectCode(() => command(ledger, 'errata', 'Dispatch', 'corr-bad-digest', 69, {
      ...base, id: 'Corr-Bad', kind: 'caption', title: '指纹不符', reason: '事实包已变化仍提交',
      factDigest: '0'.repeat(64),
      items: [{ op: 'caption', observation: 'GatePhoto', field: 'note', text: '试图改说明文字' }],
    }), 'correction-facts-changed');

    // 类型与事项不一致被拒绝
    expectCode(() => command(ledger, 'errata', 'Dispatch', 'corr-kind-mix', 69, {
      ...base, id: 'Corr-Mix', kind: 'caption', title: '混类', reason: 'caption 里放归属事项',
      factDigest: facts.factDigest,
      items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 4, post: 'Stone' }],
    }), 'correction-kind-mismatch');

    // 只有调度员能提交勘误
    expectCode(() => command(ledger, 'errata', 'CrewA', 'corr-crew', 69, {
      ...base, id: 'Corr-Crew', kind: 'caption', title: '团队自行提交', reason: '权限测试',
      factDigest: facts.factDigest,
      items: [{ op: 'caption', observation: 'GatePhoto', field: 'note', text: '团队改说明' }],
    }), 'actor-not-allowed');
    assert.equal(ledger.snapshot().corrections.length, 0);

    // 两份照片改挂到第二次 Stone 到访（KeeperC 的 SillGuide 段）——归属类勘误
    const submitted = command(ledger, 'errata', 'Dispatch', 'corr-album', 70, {
      ...base, id: 'Corr-Album', kind: 'attribution',
      title: '两张石碑照片应归属第二次到访',
      reason: '交班复核确认两张照片拍摄方向对应 SillGuide 段二次经过石碑，原挂在 KeeperA 的首过到访',
      factDigest: facts.factDigest,
      items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 4, post: 'Stone' }],
    }).response.result as Correction;
    assert.equal(submitted.status, 'investigating');
    assert.deepEqual(submitted.scope, { observations: ['StoneAlbum'], visits: [1, 4] });
    assert.deepEqual(submitted.requiredReviewers, ['KeeperC']);
    assert.deepEqual(submitted.impact.losesMilestoneSupport, ['Stone#1']);
    assert.deepEqual(submitted.impact.urgentReopened, ['StoneAlbum']);
    assert.equal(submitted.basis.observations.length, 4); // 提交当时的事实被冻结
    assert.equal(submitted.suspendsCloseoutSeq, 1);

    // 生效前旧凭单仍可查且仍可独立核验，材料保持签发当日样子
    const oldDuring = portableCloseout(ledger.snapshot(), 'CrewA', 'Double', 1);
    assert.ok(verifyCompletion(oldDuring).valid);
    assert.equal(oldDuring.evidence.data.find(o => o.id === 'StoneAlbum')?.visit, 1);
    const archiveDuring = caseArchiveView(ledger.snapshot(), 'Dispatch', 'Double');
    assert.equal(archiveDuring.closeouts[0].status, 'suspended');
    assert.equal(archiveDuring.closeouts[0].suspendedAt, 70);
    assert.equal(archiveDuring.closeouts[0].suspensionLog[0].correction, 'Corr-Album');

    // 旧复核人 KeeperA 与另一路段管理人 KeeperB 都无权确认改挂后的照片
    expectCode(() => command(ledger, 'errataReview', 'KeeperA', 'rev-corr-a-old', 71,
      { correction: 'Corr-Album', result: 'accept', note: '旧复核人试图确认' }), 'actor-not-allowed');
    expectCode(() => command(ledger, 'errataReview', 'KeeperB', 'rev-corr-a-kb', 71,
      { correction: 'Corr-Album', result: 'accept', note: '无关路段管理人' }), 'actor-not-allowed');
    // 真实负责者 KeeperC 办理复核
    command(ledger, 'errataReview', 'KeeperC', 'rev-corr-a', 71,
      { correction: 'Corr-Album', result: 'accept', note: 'SillGuide 段二次经过现场核对，两张照片确属本次到访' });

    // 暂停期间允许补充调查材料：为首过 Stone 补一份复核通过的记录
    command(ledger, 'observe', 'CrewA', 'obs-first-pass', 72, {
      ...base, id: 'StoneFirstPass', post: 'Stone', visit: 1, category: 'condition', severity: 'routine',
      note: '第一次经过石碑平台时补充的平台整体照',
      refs: [{ media: 'image', sha256: H('f'), label: '石碑首过整体' }],
    });
    command(ledger, 'review', 'KeeperA', 'rev-first-pass', 73,
      { observation: 'StoneFirstPass', result: 'accept', note: '首过石碑材料复核通过' });

    // 第二份独立勘误：只改 GatePhoto 的照片说明（caption），涉及不同观察、不同管理人
    const factsB = correctionFactsView(ledger.snapshot(), 'Dispatch', 'Double');
    const caption = command(ledger, 'errata', 'Dispatch', 'corr-caption', 74, {
      ...base, id: 'Corr-Caption', kind: 'caption', title: '更正东闸照片说明',
      reason: '原说明漏记标识年代，材料指纹与归属均不变',
      factDigest: factsB.factDigest,
      items: [{ op: 'caption', observation: 'GatePhoto', field: 'label', ref: H('e'), text: '东闸入口标识（勘误说明）' }],
    }).response.result as Correction;
    assert.deepEqual(caption.requiredReviewers, ['KeeperA']);
    assert.deepEqual(caption.impact, { losesMilestoneSupport: [], urgentReopened: [] });
    command(ledger, 'errataReview', 'KeeperA', 'rev-corr-caption', 75,
      { correction: 'Corr-Caption', result: 'accept', note: '说明文字与照片内容一致' });

    // 两份勘误曾同时处于调查中，分别可查明
    const list = listCorrectionsView(ledger.snapshot(), 'Dispatch', 'Double');
    assert.deepEqual(list.items.map(item => [item.id, item.status]),
      [['Corr-Album', 'investigating'], ['Corr-Caption', 'investigating']]);
    const detailC = correctionDetailView(ledger.snapshot(), 'KeeperC', 'Corr-Album');
    assert.equal(detailC.correction.basis, undefined); // 管理人不看调度员全包
    assert.ok(detailC.reviewPack?.observations.some(o => o.id === 'StoneAlbum'));
    assert.equal(detailC.canReview, true);

    // 调度员签发归属勘误，产生 v2
    const issuedA = command(ledger, 'errataIssue', 'Dispatch', 'issue-corr-a', 76,
      { ...base, correction: 'Corr-Album' }).response.result as {
      correction: Correction; closeout: Closeout; lifecycle: { status: string };
    };
    assert.equal(issuedA.correction.status, 'issued');
    assert.equal(issuedA.correction.closeoutSeq, 2);
    assert.equal(issuedA.closeout.seq, 2);
    assert.equal(issuedA.lifecycle.status, 'current');
    assert.deepEqual(issuedA.closeout.corrections, ['Corr-Album']);
    assert.equal(issuedA.closeout.viaCorrection, 'Corr-Album');

    const snapAfterA = ledger.snapshot();
    const cert2 = portableCloseout(snapAfterA, 'CrewA', 'Double', 2);
    assert.ok(verifyCompletion(cert2).valid);
    assert.equal(cert2.evidence.data.find(o => o.id === 'StoneAlbum')?.visit, 4);
    assert.equal(cert2.evidence.data.find(o => o.id === 'StoneAlbum')?.post, 'Stone');
    // 旧版本凭单仍指向签发当日的错误归属，且依然核验通过
    const cert1After = portableCloseout(snapAfterA, 'CrewA', 'Double', 1);
    assert.ok(verifyCompletion(cert1After).valid);
    assert.equal(cert1After.evidence.data.find(o => o.id === 'StoneAlbum')?.visit, 1);
    // 只有涉及该判断的旧复核失效，其它复核不动
    const albumReviews = snapAfterA.dossier.reviews.filter(r => r.observation === 'StoneAlbum');
    assert.equal(albumReviews.find(r => r.by === 'KeeperA' && !r.correction)?.invalidatedBy, 'Corr-Album');
    assert.equal(albumReviews.find(r => r.by === 'KeeperC')?.correction, 'Corr-Album');
    assert.equal(snapAfterA.dossier.reviews.find(r => r.observation === 'BypassMark')?.invalidatedBy, undefined);
    assert.equal(snapAfterA.dossier.reviews.find(r => r.observation === 'GatePhoto')?.invalidatedBy, undefined);

    const archiveAfterA = caseArchiveView(snapAfterA, 'Dispatch', 'Double');
    assert.deepEqual(archiveAfterA.closeouts.map(c => [c.seq, c.status]), [[1, 'superseded'], [2, 'current']]);
    const v1 = archiveAfterA.closeouts.find(c => c.seq === 1)!;
    assert.equal(v1.suspendedAt, 70);
    assert.equal(v1.supersededAt, 76);
    assert.equal(v1.supersededByCorrection, 'Corr-Album');

    // 独立的 caption 勘误随后再签发，形成 v3 累计结论
    const issuedB = command(ledger, 'errataIssue', 'Dispatch', 'issue-corr-caption', 77,
      { ...base, correction: 'Corr-Caption' }).response.result as { closeout: Closeout };
    assert.equal(issuedB.closeout.seq, 3);
    assert.deepEqual(issuedB.closeout.corrections, ['Corr-Album', 'Corr-Caption']);

    const finalSnap = ledger.snapshot();
    const currentCert = portableCloseout(finalSnap, 'CrewA', 'Double'); // 默认当前版本
    assert.equal(currentCert.closeout.seq, 3);
    assert.ok(verifyCompletion(currentCert).valid);
    assert.equal(currentCert.evidence.data.find(o => o.id === 'GatePhoto')?.refs[0].label, '东闸入口标识（勘误说明）');
    // v2 冻结在 Corr-Album 签发时刻：说明仍是旧文案
    const cert2Final = portableCloseout(finalSnap, 'CrewA', 'Double', 2);
    assert.equal(cert2Final.evidence.data.find(o => o.id === 'GatePhoto')?.refs[0].label, '东闸标识');
    // v1 永远是签发当日材料
    const cert1Final = portableCloseout(finalSnap, 'CrewA', 'Double', 1);
    assert.ok(verifyCompletion(cert1Final).valid);
    assert.equal(cert1Final.evidence.data.find(o => o.id === 'GatePhoto')?.refs[0].label, '东闸标识');

    const finalArchive = caseArchiveView(finalSnap, 'Dispatch', 'Double');
    assert.deepEqual(finalArchive.closeouts.map(c => [c.seq, c.status]),
      [[1, 'superseded'], [2, 'superseded'], [3, 'current']]);
    assert.deepEqual(finalArchive.corrections.map(c => [c.id, c.status, c.closeoutSeq]),
      [['Corr-Album', 'issued', 2], ['Corr-Caption', 'issued', 3]]);
    assert.ok(finalArchive.correctionEvents.some(e => e.type === 'correction-submitted'));
    assert.ok(finalArchive.correctionEvents.some(e => e.type === 'correction-issued'));

    // 管理人收件箱能查到复核请求与新凭单通知
    const keeperCInbox = personalInbox(finalSnap, 'KeeperC', 0, 100, true);
    assert.ok(keeperCInbox.items.some(i => i.kind === 'errata-review-requested' && i.detail.includes('Corr-Album')));
    const crewInbox = personalInbox(finalSnap, 'CrewA', 0, 100, true);
    assert.ok(crewInbox.items.some(i => i.kind === 'field-closeout' && i.detail === currentCert.closeout.issueDigest));

    // 不存在的勘误/版本
    expectCode(() => command(ledger, 'errataReview', 'KeeperA', 'rev-missing', 78,
      { correction: 'Nope', result: 'accept', note: 'x' }), 'missing-correction');
    expectCode(() => command(ledger, 'errataIssue', 'Dispatch', 'issue-missing', 78,
      { ...base, correction: 'Nope' }), 'missing-correction');
    expectCode(() => portableCloseout(finalSnap, 'CrewA', 'Double', 9), 'missing-closeout');
  } finally {
    ledger.close();
  }
});

test('caption-only 勘误不暂停凭单且沿用旧复核；再签发后旧摘要与新结论分别可验', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const held = hold(ledger, request({ milestones: ['Stone'] }));
    const issued = issue(ledger, held, 2);
    travel(ledger, issued);
    const base = { case: 'Survey', revision: 1 };
    command(ledger, 'observe', 'CrewA', 'add-stone-cap', 33, {
      ...base, id: 'StoneProof', post: 'Stone', visit: 1, category: 'condition', severity: 'routine',
      note: '石碑台阶有松动，照片已留存', refs: [{ media: 'image', sha256: H('a'), label: '平台照片' }],
    });
    command(ledger, 'review', 'KeeperA', 'review-stone-cap', 34,
      { observation: 'StoneProof', result: 'accept', note: '核对无异议' });
    const sealed = command(ledger, 'seal', 'Dispatch', 'seal-cap', 35, base).response.result as Closeout;
    assert.equal(sealed.seq, 1);
    assert.equal(ledger.snapshot().dossier.lifecycle[0].status, 'current');

    const facts = correctionFactsView(ledger.snapshot(), 'Dispatch', 'Survey');
    const corr = command(ledger, 'errata', 'Dispatch', 'corr-cap', 36, {
      ...base, id: 'Corr-Cap', kind: 'caption', title: '更正照片说明文字',
      reason: '原标签把石碑平台写成台阶，材料指纹与到访不变',
      factDigest: facts.factDigest,
      items: [{ op: 'caption', observation: 'StoneProof', field: 'label', ref: H('a'), text: '石碑平台照片' }],
    }).response.result as Correction;
    assert.deepEqual(corr.requiredReviewers, ['KeeperA']);
    assert.deepEqual(corr.impact, { losesMilestoneSupport: [], urgentReopened: [] });
    assert.equal(ledger.snapshot().dossier.lifecycle[0].status, 'current'); // 说明更正不暂停有效凭单

    command(ledger, 'errataReview', 'KeeperA', 'rev-cap', 37,
      { correction: 'Corr-Cap', result: 'accept', note: '说明与照片内容一致' });
    const reissued = command(ledger, 'errataIssue', 'Dispatch', 'issue-cap', 38,
      { ...base, correction: 'Corr-Cap' }).response.result as { closeout: Closeout };
    assert.equal(reissued.closeout.seq, 2);

    const snap = ledger.snapshot();
    assert.deepEqual(snap.dossier.lifecycle.map(row => [row.seq, row.status]),
      [[1, 'superseded'], [2, 'current']]);
    // 适用信息未变：原观察复核不被失效，新复核以勘误转化记录追加
    const originalReview = snap.dossier.reviews.find(r => r.observation === 'StoneProof' && r.by === 'KeeperA' && !r.correction);
    assert.equal(originalReview?.invalidatedBy, undefined);
    assert.ok(snap.dossier.reviews.some(r => r.observation === 'StoneProof' && r.correction === 'Corr-Cap'));

    const cert2 = portableCloseout(snap, 'CrewA', 'Survey', 2);
    assert.ok(verifyCompletion(cert2).valid);
    assert.equal(cert2.evidence.data[0].refs[0].label, '石碑平台照片');
    const cert1 = portableCloseout(snap, 'CrewA', 'Survey', 1);
    assert.ok(verifyCompletion(cert1).valid);
    assert.equal(cert1.evidence.data[0].refs[0].label, '平台照片');
  } finally {
    ledger.close();
  }
});

test('重叠或矛盾的两份勘误可同时调查，但最终只有一套事实能签发，败者可驳回留痕', () => {
  const ledger = new Ledger(':memory:', correctionCatalog());
  try {
    setupDouble(ledger);
    const base = { case: 'Double', revision: 1 };
    const digest = factsDigest(ledger);

    // 两份勘误都改同一张 StoneAlbum 的归属，但目标到访相互矛盾（v4 Stone vs v3 Bypass）
    command(ledger, 'errata', 'Dispatch', 'move-a', 70, {
      ...base, id: 'Corr-MoveA', kind: 'attribution', title: '照片属于二次石碑到访',
      reason: '照片方向对应 SillGuide', factDigest: digest,
      items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 4, post: 'Stone' }],
    });
    command(ledger, 'errata', 'Dispatch', 'move-b', 71, {
      ...base, id: 'Corr-MoveB', kind: 'attribution', title: '照片属于回车点到访',
      reason: '另一份调查认为照片拍于 Bypass', factDigest: digest,
      items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 3, post: 'Bypass' }],
    });
    const list = listCorrectionsView(ledger.snapshot(), 'Dispatch', 'Double');
    assert.equal(list.items.length, 2);
    const detailB = correctionDetailView(ledger.snapshot(), 'Dispatch', 'Corr-MoveB');
    assert.deepEqual(detailB.conflicts.map(c => c.id), ['Corr-MoveA']);

    command(ledger, 'errataReview', 'KeeperC', 'rev-move-a', 72,
      { correction: 'Corr-MoveA', result: 'accept', note: '确属二次石碑' });
    command(ledger, 'errataReview', 'KeeperC', 'rev-move-b', 72,
      { correction: 'Corr-MoveB', result: 'accept', note: '调查并行，先行签署复核' });

    // 为胜出版本补齐首过支持材料
    command(ledger, 'observe', 'CrewA', 'first-pass-2', 73, {
      ...base, id: 'StoneFirstPass', post: 'Stone', visit: 1, category: 'condition', severity: 'routine',
      note: '首过石碑整体照', refs: [{ media: 'image', sha256: H('f'), label: '首过' }],
    });
    command(ledger, 'review', 'KeeperA', 'rev-first-2', 74,
      { observation: 'StoneFirstPass', result: 'accept', note: '通过' });

    const win = command(ledger, 'errataIssue', 'Dispatch', 'issue-move-a', 75,
      { ...base, correction: 'Corr-MoveA' }).response.result as { closeout: Closeout };
    assert.equal(win.closeout.seq, 2);

    // 第二份重叠勘误再签发必须被排他规则拒绝
    expectCode(() => command(ledger, 'errataIssue', 'Dispatch', 'issue-move-b', 76,
      { ...base, correction: 'Corr-MoveB' }), 'correction-conflict');
    // 驳回败者并记录理由
    const rejected = command(ledger, 'errataReject', 'Dispatch', 'reject-move-b', 77,
      { correction: 'Corr-MoveB', reason: '与已签发 Corr-MoveA 对同一材料的归属矛盾，只采用一套事实' }
    ).response.result as Correction;
    assert.equal(rejected.status, 'rejected');
    assert.match(rejected.rejectReason ?? '', /矛盾/);
    expectCode(() => command(ledger, 'errataReview', 'KeeperC', 'rev-after-reject', 78,
      { correction: 'Corr-MoveB', result: 'accept', note: '已关闭' }), 'correction-closed');
    expectCode(() => command(ledger, 'errataIssue', 'Dispatch', 'issue-after-reject', 78,
      { ...base, correction: 'Corr-MoveB' }), 'correction-closed');

    const snap = ledger.snapshot();
    const archive = caseArchiveView(snap, 'Dispatch', 'Double');
    assert.deepEqual(archive.closeouts.map(c => [c.seq, c.status]), [[1, 'superseded'], [2, 'current']]);
    assert.deepEqual(archive.corrections.map(c => [c.id, c.status]),
      [['Corr-MoveA', 'issued'], ['Corr-MoveB', 'rejected']]);
    const current = portableCloseout(snap, 'CrewA', 'Double');
    assert.equal(current.closeout.seq, 2);
    assert.equal(current.evidence.data.find(o => o.id === 'StoneAlbum')?.visit, 4);
    assert.ok(verifyCompletion(current).valid);
  } finally {
    ledger.close();
  }
});

test('勘误后的事实仍缺复核支持则拒绝签发，调查材料在暂停期间持续可查', () => {
  const ledger = new Ledger(':memory:', correctionCatalog());
  try {
    setupDouble(ledger);
    const base = { case: 'Double', revision: 1 };
    const digest = factsDigest(ledger);
    // 归属勘误把唯一支撑首过 Stone 的紧急观察移走，且不补任何材料
    command(ledger, 'errata', 'Dispatch', 'corr-broken', 70, {
      ...base, id: 'Corr-Broken', kind: 'attribution', title: '移动紧急照片但不补料',
      reason: '用于验证签发门槛', factDigest: digest,
      items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 4, post: 'Stone' }],
    });
    command(ledger, 'errataReview', 'KeeperC', 'rev-broken', 71,
      { correction: 'Corr-Broken', result: 'accept', note: '新到访管理人确认' });
    // 门槛失败：命令整体回滚，不产生新版本，勘误仍在调查中
    expectCode(() => command(ledger, 'errataIssue', 'Dispatch', 'issue-broken', 72,
      { ...base, correction: 'Corr-Broken' }), 'correction-not-resolved');
    const snap = ledger.snapshot();
    assert.equal(snap.dossier.closeouts.length, 1);
    assert.equal(snap.dossier.lifecycle[0].status, 'suspended');
    assert.equal(snap.corrections[0].status, 'investigating');
    assert.equal(snap.dossier.reviews.find(r => r.observation === 'StoneAlbum' && r.by === 'KeeperA')?.invalidatedBy, undefined);
    // 调查中材料与旧凭单仍可查到并核验
    const detail = correctionDetailView(snap, 'Dispatch', 'Corr-Broken');
    assert.equal(detail.correction.id, 'Corr-Broken');
    assert.ok(detail.correction.basis!.observations.some(o => o.id === 'StoneAlbum'));
    assert.ok(verifyCompletion(portableCloseout(snap, 'CrewA', 'Double', 1)).valid);

    // 调度员驳回该勘误后，唯一暂停原因消失，原凭单恢复当前有效，暂停史保留
    const restored = command(ledger, 'errataReject', 'Dispatch', 'reject-broken', 73,
      { correction: 'Corr-Broken', reason: '调查不成立，照片维持原归属' }).response.result as Correction;
    assert.equal(restored.status, 'rejected');
    const after = ledger.snapshot();
    assert.equal(after.dossier.lifecycle[0].status, 'current');
    assert.equal(after.dossier.lifecycle[0].suspendedAt, undefined);
    assert.equal(after.dossier.lifecycle[0].suspensionLog[0].resolvedAt, 73);
    assert.equal(caseArchiveView(after, 'Dispatch', 'Double').closeouts[0].status, 'current');
  } finally {
    ledger.close();
  }
});

test('visit 类勘误直接更正到访记录：责任管理人按到访归属确定，门槛未满足时不得再签发', () => {
  const ledger = new Ledger(':memory:', correctionCatalog());
  try {
    setupDouble(ledger);
    const base = { case: 'Double', revision: 1 };
    const digest = factsDigest(ledger);

    // 更正第一次 Stone 到访本身（误登记作废）；该到访关联紧急照片 StoneAlbum
    const corr = command(ledger, 'errata', 'Dispatch', 'corr-visit', 70, {
      ...base, id: 'Corr-Visit', kind: 'visit',
      title: '第一次石碑到访登记应作废',
      reason: '核对通行记录发现 Main 段退出与现场交接重复登记，首过未在石碑形成独立到访',
      factDigest: digest,
      items: [{ op: 'visit', visit: 1, action: 'void', note: '重复登记的到访记录作废，原始通行证据保留' }],
    }).response.result as Correction;
    assert.equal(corr.kind, 'visit');
    assert.deepEqual(corr.scope, { observations: [], visits: [1] });
    assert.deepEqual(corr.requiredReviewers, ['KeeperA']);
    assert.deepEqual(corr.impact.urgentReopened, ['StoneAlbum']);
    assert.equal(corr.suspendsCloseoutSeq, 1);
    assert.equal(ledger.snapshot().dossier.lifecycle[0].status, 'suspended');

    // 二次到访的管理人 KeeperC 无权复核这次针对 v1 的到访更正
    expectCode(() => command(ledger, 'errataReview', 'KeeperC', 'rev-visit-wrong', 71,
      { correction: 'Corr-Visit', result: 'accept', note: '不是我的到访' }), 'actor-not-allowed');
    command(ledger, 'errataReview', 'KeeperA', 'rev-visit', 71,
      { correction: 'Corr-Visit', result: 'accept', note: '到访登记确属重复，同意更正' });

    // 被作废到访上的紧急观察没有可沿用的有效复核 -> 再签发被门槛拦截且整体回滚
    expectCode(() => command(ledger, 'errataIssue', 'Dispatch', 'issue-visit', 72,
      { ...base, correction: 'Corr-Visit' }), 'correction-not-resolved');
    const snap = ledger.snapshot();
    assert.equal(snap.dossier.closeouts.length, 1);
    assert.equal(snap.corrections[0].status, 'investigating');
    assert.equal(snap.dossier.reviews.find(r => r.observation === 'StoneAlbum' && r.by === 'KeeperA')?.invalidatedBy, undefined);

    // 驳回该到访勘误后原凭单恢复有效，暂停与复核过程全部留痕
    command(ledger, 'errataReject', 'Dispatch', 'reject-visit', 73,
      { correction: 'Corr-Visit', reason: '复核后认定首过到访成立，维持原到访记录' });
    const after = ledger.snapshot();
    assert.equal(after.dossier.lifecycle[0].status, 'current');
    assert.equal(after.dossier.lifecycle[0].suspensionLog[0].correction, 'Corr-Visit');
    assert.equal(after.dossier.lifecycle[0].suspensionLog[0].resolvedAt, 73);
    assert.ok(verifyCompletion(portableCloseout(after, 'CrewA', 'Double', 1)).valid);
  } finally {
    ledger.close();
  }
});

test('HTTP 上两份勘误可并发提交，查询端点与历史版本导出可用', async t => {
  const ledger = new Ledger(':memory:', correctionCatalog());
  setupDouble(ledger);
  const server = surveyServer(ledger);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    ledger.close();
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string, actor: string) => fetch(origin + path, { headers: { 'x-survey-actor': actor } });
  const postCommand = (body: unknown) => fetch(origin + '/commands', {
    method: 'POST',
    headers: { 'x-survey-actor': 'Dispatch', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const digest = correctionFactsView(ledger.snapshot(), 'Dispatch', 'Double').factDigest;
  const draft = (id: string, key: string, item: unknown, at: number) => ({
    operation: 'errata', actor: 'Dispatch', key, at,
    input: { case: 'Double', revision: 1, id, kind: 'caption', title: id, reason: '并发勘误测试说明', factDigest: digest, items: [item] },
  });
  const [r1, r2] = await Promise.all([
    postCommand(draft('Corr-H1', 'http-corr-h1',
      { op: 'caption', observation: 'GatePhoto', field: 'label', ref: H('e'), text: 'HTTP 并发说明甲' }, 80)),
    postCommand(draft('Corr-H2', 'http-corr-h2',
      { op: 'caption', observation: 'BypassMark', field: 'label', ref: H('b'), text: 'HTTP 并发说明乙' }, 80)),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const b1 = await r1.json() as { response: { result: Correction } };
  const b2 = await r2.json() as { response: { result: Correction } };
  assert.equal(b1.response.result.id, 'Corr-H1');
  assert.equal(b2.response.result.id, 'Corr-H2');
  assert.equal(ledger.snapshot().corrections.length, 2);

  const listed = await (await get('/cases/Double/corrections', 'Dispatch')).json() as { items: Correction[] };
  assert.deepEqual(listed.items.map(i => i.id), ['Corr-H1', 'Corr-H2']);
  const detail = await (await get('/corrections/Corr-H1', 'KeeperA')).json() as { canReview: boolean };
  assert.equal(detail.canReview, true);
  const archiveResp = await get('/cases/Double/archive', 'Dispatch');
  assert.equal(archiveResp.status, 200);
  const oldCert = await (await get('/cases/Double/closeout?seq=1', 'CrewA')).json() as ReturnType<typeof portableCloseout>;
  assert.equal(oldCert.closeout.seq, 1);
  assert.ok(verifyCompletion(oldCert).valid);
  const badSeq = await get('/cases/Double/closeout?seq=9', 'CrewA');
  assert.equal(badSeq.status, 404);
  const factsForbidden = await get('/cases/Double/correction-facts', 'KeeperA');
  assert.equal(factsForbidden.status, 403);
});
