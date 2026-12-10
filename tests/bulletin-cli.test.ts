import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { cutover, earlier, issuer, later, oldLast } from '../examples/synthetic.js';
import { hexDigest } from '../src/wire/bytes.js';
import { encodeEdition } from '../src/wire/edition.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
const boothA = '甲展台';
const boothB = '乙展台';

function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8' });
}
function json(stdout: string): any {
  return JSON.parse(stdout);
}

async function workspace(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'exhibit-bulletin-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('端到端：两展台撤回/替换/空缺/乱序/夜班全流程', async context => {
  const dir = await workspace(context);
  const p = (name: string) => join(dir, name);
  const oldBin = p('old.bin');
  const newBin = p('new.bin');
  const ledger = p('ledger.xlog');
  const recallBin = p('recall.xbul');
  const replaceBin = p('replace.xbul');
  const receiptOut = p('handover.xcvr');

  await writeFile(p('old.json'), JSON.stringify(earlier()));
  await writeFile(p('new.json'), JSON.stringify(later()));
  assert.equal(invoke('pack', p('old.json'), oldBin).status, 0);
  assert.equal(invoke('pack', p('new.json'), newBin).status, 0);
  const oldDigest = hexDigest(encodeEdition(earlier()));

  // 第一处展台先撤回旧版 17。
  await writeFile(p('recall.json'), JSON.stringify({
    eventId: 'REC-1',
    target: { issuer, number: 17 },
    scope: [boothA],
    targetDigest: oldDigest,
  }));
  const madeRecall = invoke('make-recall', p('recall.json'), recallBin);
  assert.equal(madeRecall.status, 0, madeRecall.stderr);
  assert.equal(json(madeRecall.stdout).eventId, 'REC-1');

  // 公告可独立核验。
  const inspected = invoke('inspect-bulletin', recallBin);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(json(inspected.stdout).kind, 'recall');

  // 乱序：先投递替换（撤回未登记）必须被拒绝。
  await writeFile(p('replace.json'), JSON.stringify({
    eventId: 'REP-1',
    target: { issuer, number: 17 },
    scope: [boothA],
    respondsTo: 'REC-1',
    recalledDigest: oldDigest,
    editionPath: newBin,
  }));
  const earlyReplace = invoke('make-replace', p('replace.json'), replaceBin);
  assert.equal(earlyReplace.status, 0, earlyReplace.stderr);
  assert.equal(invoke('ingest-bulletin', ledger, replaceBin).status, 1);

  // 登记撤回。
  const ingestRecall = invoke('ingest-bulletin', ledger, recallBin);
  assert.equal(ingestRecall.status, 0, ingestRecall.stderr);
  assert.equal(json(ingestRecall.stdout).repeated, false);

  // 重复投递撤回幂等，不产生新序号。
  const repeat = invoke('ingest-bulletin', ledger, recallBin);
  assert.equal(json(repeat.stdout).repeated, true);
  assert.equal(json(repeat.stdout).ledgerSize, 1);

  // 只撤回未替换：甲展台明确空缺，不能交接。
  await writeFile(p('status-a.json'), JSON.stringify({ issuer, number: 17, booth: boothA }));
  const gap = invoke('ledger-status', ledger, p('status-a.json'));
  assert.equal(json(gap.stdout).status, 'recalled');
  assert.match(json(gap.stdout).reason, /没有可发的有效新册/);

  await writeFile(p('handover.json'), JSON.stringify({
    eventId: 'H-1',
    booth: boothA,
    day: oldLast,
    request: {
      edition: { issuer, number: 17 },
      destination: boothA,
      selections: [{ service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2 }],
    },
  }));
  const blocked = invoke('make-handover', ledger, p('handover.json'), oldBin, newBin, '--out', receiptOut);
  assert.equal(blocked.status, 1);
  assert.match(json(blocked.stderr).message, /撤回材料不能再签发/);

  // 乙展台未涉及，继续用旧册完成交接（夜班保留旧车号）。
  await writeFile(p('handover-b.json'), JSON.stringify({
    eventId: 'H-2',
    booth: boothB,
    day: oldLast,
    request: {
      edition: { issuer, number: 17 },
      destination: boothB,
      selections: [{ service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2 }],
    },
  }));
  const okHandover = invoke('make-handover', ledger, p('handover-b.json'), oldBin, newBin, '--out', receiptOut);
  assert.equal(okHandover.status, 0, okHandover.stderr);
  assert.equal(json(okHandover.stdout).tickets, 1);
  const receiptDigest = json(okHandover.stdout).receiptDigest;

  // 替换到位后甲展台恢复，使用新版 18。
  const ingestReplace = invoke('ingest-bulletin', ledger, replaceBin);
  assert.equal(ingestReplace.status, 0, ingestReplace.stderr);
  const active = invoke('ledger-status', ledger, p('status-a.json'));
  assert.equal(json(active.stdout).status, 'active');

  // 跨午夜查询：始发日在旧册有效期内仍打出旧车号 Q011。
  await writeFile(p('find.json'), JSON.stringify({
    issuer, from: 'RIVER', to: 'YARD',
    earliest: { day: cutover, minute: 0 },
    latest: { day: cutover, minute: 120 },
  }));
  const night = invoke('booth-find', ledger, boothA, p('find.json'), oldBin, newBin);
  assert.equal(night.status, 0, night.stderr);
  assert.equal(json(night.stdout).entries[0].printedLabel, 'Q011');
  assert.equal(json(night.stdout).entries[0].edition.number, 17);

  // 交接可按事件号回读，且取回的交接件能独立通过离线核验。
  const readback = invoke('readback', ledger, 'H-2');
  assert.equal(readback.status, 0, readback.stderr);
  assert.equal(json(readback.stdout).receiptDigest, receiptDigest);
  const verify = invoke('readback-receipt', ledger, 'H-2', p('recovered.xcvr'));
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(json(verify.stdout).receiptFingerprint, receiptDigest);
  const direct = invoke('verify-receipt', receiptOut);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(json(direct.stdout).receiptFingerprint, receiptDigest);

  // 日志导出后目录里没有残留临时文件。
  const exported = invoke('ledger-export', ledger, p('exported.xlog'));
  assert.equal(exported.status, 0, exported.stderr);
  const files = await readdir(dir);
  assert.equal(files.some(name => name.includes('.partial')), false);
});
