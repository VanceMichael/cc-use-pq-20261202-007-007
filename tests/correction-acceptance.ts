import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { verifyCompletion } from '../src/service/evidence-export.js';

/**
 * 可重复的交班勘误端到端流程：
 * 同一站点 Stone 当天两次到访（KeeperA 的 Main 首过 / KeeperC 的 SillGuide 二次），
 * 两张照片被错挂到首过到访。调度员核对事实包后并发提交两份独立勘误
 * （归属更正 + 说明更正），两位真实负责管理人并发复核，补料后依次再签发，
 * 并核验旧凭单、新凭单与归档时间线。
 *
 * 运行：npm run correction-acceptance
 */
const catalogPath = fileURLToPath(new URL('../../examples/correction-scenario.json', import.meta.url));
const child = spawn(process.execPath, ['dist/src/server.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: '0', SURVEY_DB: ':memory:', SURVEY_CATALOG: catalogPath },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const lines = createInterface({ input: child.stdout! });
const done = once(child, 'close');
const deadline = setTimeout(() => child.kill('SIGKILL'), 20_000);

try {
  const startup = await Promise.race([
    once(lines, 'line').then(([line]) => String(line)),
    done.then(() => { throw new Error('勘误验收工作台在就绪前结束'); }),
  ]);
  const base = startup.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, startup);
  let sequence = 0;

  async function invoke<T>(operation: string, actor: string, at: number, input: unknown): Promise<T> {
    const response = await fetch(base + '/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-survey-actor': actor },
      body: JSON.stringify({ operation, actor, at, input, key: 'CorrStep-' + (++sequence) }),
    });
    const data = await response.json() as { response: { result: T }; code?: string; error?: string };
    assert.equal(response.status, 200, JSON.stringify(data));
    return data.response.result;
  }

  const getJson = async <T>(path: string, actor: string): Promise<T> => {
    const response = await fetch(base + path, { headers: { 'x-survey-actor': actor } });
    assert.equal(response.status, 200, path + ' -> ' + response.status);
    return await response.json() as T;
  };

  // 1. 安排双经过站点的踏勘并完成封存
  const held = await invoke<{
    request: { id: string }; revision: number;
    plan: { start: number; end: number; legs: { reach: string; start: number; end: number }[] };
    requiredConfirmers: string[];
  }>('hold', 'CrewA', 1, {
    request: {
      id: 'Double', party: 4, mode: 'assisted', purpose: 'survey',
      from: 'Gate', to: 'Bank', earliest: 20, deadline: 120, milestones: ['Stone', 'Bypass'],
    },
    expiresIn: 30,
  });
  assert.deepEqual(held.plan.legs.map(leg => leg.reach),
    ['Main', 'BankLoop', 'Alternate', 'SillGuide', 'StoneBank']);
  const one = { case: held.request.id, revision: held.revision };
  for (const keeper of held.requiredConfirmers) {
    await invoke('confirm', keeper, 2, one);
  }
  const issued = await invoke<{ receipt?: { digest: string } }>('issue', 'Dispatch', 3, one);
  const receipt = { ...one, digest: issued.receipt!.digest };
  await invoke('checkIn', 'GuideA', held.plan.start, receipt);
  for (const [leg, edge] of held.plan.legs.entries()) {
    await invoke('enter', 'GuideA', edge.start, { ...receipt, leg });
    await invoke('leave', 'GuideA', edge.end, { ...receipt, leg });
  }
  await invoke('finish', 'GuideA', held.plan.end, { ...receipt, disposition: 'normal' });

  const hex = (ch: string) => ch.repeat(64);
  const baseObs = { case: 'Double', revision: 1 };
  const observations = [
    { id: 'GatePhoto', post: 'Gate', visit: 0, category: 'marker', severity: 'routine',
      note: '东闸入口标识照片', refs: [{ media: 'image', sha256: hex('e'), label: '东闸标识' }] },
    { id: 'StoneAlbum', post: 'Stone', visit: 1, category: 'condition', severity: 'urgent',
      note: '石碑平台两张照片，拍摄方向对应二次经过',
      refs: [{ media: 'image', sha256: hex('1'), label: '石碑照片甲' },
        { media: 'image', sha256: hex('2'), label: '石碑照片乙' }] },
    { id: 'BypassMark', post: 'Bypass', visit: 3, category: 'marker', severity: 'routine',
      note: '旧堤回车点标记', refs: [{ media: 'image', sha256: hex('b'), label: '回车点' }] },
    { id: 'StoneSecond', post: 'Stone', visit: 4, category: 'marker', severity: 'routine',
      note: '二次经过石碑时的界石方向记录', refs: [{ media: 'image', sha256: hex('c'), label: '二次石碑' }] },
  ];
  for (const obs of observations) {
    await invoke('observe', 'CrewA', 61, { ...baseObs, ...obs });
  }
  await invoke('review', 'KeeperA', 62, { observation: 'GatePhoto', result: 'accept', note: '入口标识核对' });
  await invoke('review', 'KeeperA', 62, { observation: 'StoneAlbum', result: 'accept', note: '首过石碑原复核' });
  await invoke('review', 'KeeperC', 62, { observation: 'BypassMark', result: 'accept', note: '回车点材料' });
  await invoke('review', 'KeeperC', 62, { observation: 'StoneSecond', result: 'accept', note: '二次石碑材料' });
  await invoke('seal', 'Dispatch', 63, baseObs);

  // 2. 调度员核对当时可取得的现场事实，取得事实指纹
  const facts = await getJson<{ factDigest: string; facts: { visits: unknown[]; crossings: unknown[] } }>(
    '/cases/Double/correction-facts', 'Dispatch');
  assert.equal(facts.facts.visits.length, 6);
  assert.equal(facts.facts.crossings.length, 5);

  // 3. 两位操作者视角的两份勘误并发提交（同一事实基线，不同观察、不同责任管理人）
  const postRaw = (body: unknown, actor = 'Dispatch') => fetch(base + '/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-survey-actor': actor },
    body: JSON.stringify(body),
  });
  const concurrent = await Promise.all([
    postRaw({
      operation: 'errata', actor: 'Dispatch', key: 'accept-concurrent-album', at: 70,
      input: {
        ...baseObs, id: 'Corr-Album', kind: 'attribution',
        title: '两张石碑照片改挂第二次到访',
        reason: '照片方向对应 KeeperC 负责的 SillGuide 二次经过',
        factDigest: facts.factDigest,
        items: [{ op: 'attribute', observation: 'StoneAlbum', visit: 4, post: 'Stone' }],
      },
    }),
    postRaw({
      operation: 'errata', actor: 'Dispatch', key: 'accept-concurrent-caption', at: 70,
      input: {
        ...baseObs, id: 'Corr-Caption', kind: 'caption',
        title: '更正东闸照片说明', reason: '仅改说明文字，归属与指纹不变',
        factDigest: facts.factDigest,
        items: [{ op: 'caption', observation: 'GatePhoto', field: 'label', ref: hex('e'), text: '东闸入口标识（勘误说明）' }],
      },
    }),
  ]);
  for (const response of concurrent) assert.equal(response.status, 200, await response.text());
  const submitted = await getJson<{ items: { id: string; status: string; requiredReviewers: string[] }[] }>(
    '/cases/Double/corrections', 'Dispatch');
  assert.deepEqual(submitted.items.map(i => i.id), ['Corr-Album', 'Corr-Caption']);
  assert.deepEqual(submitted.items[0].requiredReviewers, ['KeeperC']);
  assert.deepEqual(submitted.items[1].requiredReviewers, ['KeeperA']);

  // 4. 两位真实负责管理人并发复核各自的勘误
  await Promise.all([
    invoke('errataReview', 'KeeperC', 71, {
      correction: 'Corr-Album', result: 'accept', note: '二次到访现场核对，照片确属本次',
    }),
    invoke('errataReview', 'KeeperA', 71, {
      correction: 'Corr-Caption', result: 'accept', note: '说明与照片一致',
    }),
  ]);

  // 5. 归属更正使首过 Stone 失去唯一支持：暂停期间补料并由原路段管理人复核
  await invoke('observe', 'CrewA', 72, {
    ...baseObs, id: 'StoneFirstPass', post: 'Stone', visit: 1, category: 'condition', severity: 'routine',
    note: '首过石碑平台补充整体照', refs: [{ media: 'image', sha256: hex('f'), label: '石碑首过整体' }],
  });
  await invoke('review', 'KeeperA', 73, { observation: 'StoneFirstPass', result: 'accept', note: '首过材料通过' });

  // 6. 依次再签发：归属勘误 -> v2，说明勘误 -> v3
  const issuedA = await invoke<{ closeout: { seq: number; issueDigest: string } }>(
    'errataIssue', 'Dispatch', 76, { ...baseObs, correction: 'Corr-Album' });
  assert.equal(issuedA.closeout.seq, 2);
  const issuedB = await invoke<{ closeout: { seq: number } }>(
    'errataIssue', 'Dispatch', 77, { ...baseObs, correction: 'Corr-Caption' });
  assert.equal(issuedB.closeout.seq, 3);

  // 7. 旧凭单（v1）仍给出签发当日材料且可离线核验；v2/v3 分别可验
  const v1Doc = await fetch(base + '/cases/Double/closeout?seq=1', { headers: { 'x-survey-actor': 'CrewA' } })
    .then(r => r.json()) as { closeout: { seq: number }; evidence: { data: { id: string; visit: number }[] } };
  assert.equal(v1Doc.closeout.seq, 1);
  assert.equal(v1Doc.evidence.data.find(o => o.id === 'StoneAlbum')?.visit, 1);
  assert.equal(verifyCompletion(v1Doc).valid, true);

  const v2Doc = await fetch(base + '/cases/Double/closeout?seq=2', { headers: { 'x-survey-actor': 'CrewA' } })
    .then(r => r.json());
  assert.equal(verifyCompletion(v2Doc).valid, true);
  assert.equal(v2Doc.evidence.data.find((o: { id: string }) => o.id === 'StoneAlbum').visit, 4);

  const v3Doc = await fetch(base + '/cases/Double/closeout', { headers: { 'x-survey-actor': 'CrewA' } })
    .then(r => r.json()) as {
      closeout: { seq: number }; evidence: { data: { id: string; refs: { label: string }[] }[] };
    };
  assert.equal(v3Doc.closeout.seq, 3);
  assert.equal(verifyCompletion(v3Doc).valid, true);
  assert.equal(v3Doc.evidence.data.find(o => o.id === 'GatePhoto')?.refs[0].label, '东闸入口标识（勘误说明）');

  // 8. 归档分别查明：三个版本的暂停/替代时间线与两份勘误结论
  const archive = await getJson<{
    closeouts: { seq: number; status: string; suspendedAt?: number | null; supersededAt?: number | null }[];
    corrections: { id: string; status: string; closeoutSeq: number | null }[];
  }>('/cases/Double/archive', 'Dispatch');
  assert.deepEqual(archive.closeouts.map(c => [c.seq, c.status]),
    [[1, 'superseded'], [2, 'superseded'], [3, 'current']]);
  assert.equal(archive.closeouts[0].suspendedAt, 70);
  assert.equal(archive.closeouts[0].supersededAt, 76);
  assert.deepEqual(archive.corrections.map(c => [c.id, c.status, c.closeoutSeq]),
    [['Corr-Album', 'issued', 2], ['Corr-Caption', 'issued', 3]]);

  console.log('完成两人并发交班勘误（说明更正/归属更正）、分管理人复核、暂停补料与两次再签发；旧凭单 v1 与新凭单 v2/v3 均核验通过，归档时间线完整。');
} finally {
  lines.close();
  child.kill('SIGTERM');
  await done;
  clearTimeout(deadline);
}
