import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutover, earlier, issuer, later, oldLast } from '../examples/synthetic.js';
import { BoothCatalog } from '../src/bulletin/booth-catalog.js';
import { findJourneys } from '../src/journey/display.js';
import {
  allScopes, bulletinDigest, bulletinKind, decodeBulletin, encodeBulletin,
  type RecallBulletin, type ReplaceBulletin,
} from '../src/bulletin/bulletin.js';
import { Ledger } from '../src/bulletin/ledger.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { verifyReceipt } from '../src/handover/receipt.js';
import { digest, hexDigest } from '../src/wire/bytes.js';
import { encodeEdition, inspectEdition } from '../src/wire/edition.js';

const boothA = '甲展台';
const boothB = '乙展台';
const oldKey = { issuer, number: 17 };
const newKey = { issuer, number: 18 };
const oldBytes = () => encodeEdition(earlier());
const newBytes = () => encodeEdition(later());

function recall(eventId: string, scope: readonly string[] | typeof allScopes, bytes: Buffer = oldBytes()): RecallBulletin {
  return { kind: bulletinKind.recall, eventId, target: oldKey, scope, targetDigest: hexDigest(bytes) };
}

function replacement(
  eventId: string,
  respondsTo: string,
  scope: readonly string[] | typeof allScopes,
  bytes: Buffer = newBytes(),
  recalled: Buffer = oldBytes(),
): ReplaceBulletin {
  return {
    kind: bulletinKind.replace, eventId, target: oldKey, scope,
    respondsTo, recalledDigest: hexDigest(recalled),
    edition: bytes, editionDigest: inspectEdition(bytes).fingerprint,
  };
}

function catalog(): { book: EditionBook; ledger: Ledger; booth: BoothCatalog } {
  const book = new EditionBook();
  book.publish(oldBytes());
  book.publish(newBytes());
  const ledger = new Ledger();
  return { book, ledger, booth: new BoothCatalog(book, ledger) };
}

function windowAt(day: number) {
  return {
    issuer, from: 'RIVER', to: 'YARD',
    earliest: { day, minute: 0 }, latest: { day, minute: 120 },
  };
}

const lightSelection = (origin = oldLast) => ({
  edition: oldKey, destination: boothA,
  selections: [{ service: 'LIGHT', origin, boardAt: 1, leaveAt: 2 }],
});

test('撤回与替换公告是自带摘要、可独立核验的二进制来件', () => {
  const recallBytes = encodeBulletin(recall('EV-REC-1', [boothA]));
  assert.deepEqual(recallBytes.subarray(0, 4), Buffer.from('XBUL'));
  const decoded = decodeBulletin(recallBytes);
  assert.equal(decoded.kind, bulletinKind.recall);
  assert.equal(decoded.eventId, 'EV-REC-1');
  assert.deepEqual(decoded.target, oldKey);
  assert.deepEqual(decoded.scope, [boothA]);
  if (decoded.kind === bulletinKind.recall) {
    assert.equal(decoded.targetDigest, hexDigest(oldBytes()));
  }
  const tampered = Buffer.from(recallBytes);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decodeBulletin(tampered), /摘要不符/);
  const truncated = recallBytes.subarray(0, 20);
  assert.throws(() => decodeBulletin(truncated), /可用字节少于声明长度|摘要不符/);

  const replaceBytes = encodeBulletin(replacement('EV-REP-1', 'EV-REC-1', [boothA]));
  const replaced = decodeBulletin(replaceBytes);
  assert.equal(replaced.kind, bulletinKind.replace);
  if (replaced.kind === bulletinKind.replace) {
    assert.equal(replaced.respondsTo, 'EV-REC-1');
    assert.equal(hexDigest(replaced.edition), inspectEdition(newBytes()).fingerprint);
    assert.equal(bulletinDigest(replaceBytes), hexDigest(replaceBytes));
  }
});

test('替换展册摘要不符时拒绝编码，链接到错误撤回摘要在登记时被拒绝', () => {
  const badDigest = replacement('EV-REP-X', 'EV-REC-1', [boothA]);
  assert.throws(
    () => encodeBulletin({ ...badDigest, editionDigest: '00'.repeat(32) }),
    /摘要与来件核验/,
  );
  const ledger = new Ledger();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-1', [boothA])));
  const badRecalled = replacement('EV-REP-Y', 'EV-REC-1', [boothA], newBytes(),
    encodeEdition({ ...earlier(), number: 16 }));
  assert.throws(() => ledger.ingestBulletin(encodeBulletin(badRecalled)), /撤回摘要与原撤回公告不符/);
  assert.throws(
    () => encodeBulletin({ ...badRecalled, recalledDigest: 'not-hex' }),
    /撤回原始摘要/,
  );
});

test('只撤回未替换时明确呈现空缺，绝不自动发回旧册', () => {
  const { ledger, booth } = catalog();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-2', [boothA])));
  const status = ledger.statusAt(issuer, 17, boothA);
  assert.equal(status.status, 'recalled');
  assert.match(status.reason ?? '', /没有可发的有效新册/);
  const effective = booth.effectiveForDay(issuer, boothA, oldLast);
  assert.equal('gap' in effective && effective.gap, true);
  assert.throws(() => booth.findForBooth(boothA, windowAt(cutover)), /没有可发的有效新册/);
  assert.throws(
    () => booth.makeHandover('H-1', boothA, oldLast, lightSelection()),
    /撤回材料不能再签发/,
  );
});

test('撤回不影响另一处分馆，未涉及展台继续使用原册', () => {
  const { ledger, booth } = catalog();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-3', [boothA])));
  const untouched = ledger.statusAt(issuer, 17, boothB);
  assert.equal(untouched.status, 'missing');
  const view = booth.viewForBooth(boothB);
  const found = findJourneys(view, windowAt(cutover));
  assert.equal(found.entries[0].printedLabel, 'Q011');
  assert.equal(found.entries[0].edition.number, 17);
  const { receipt, readback } = booth.makeHandover('H-2', boothB, oldLast, {
    ...lightSelection(), destination: boothB,
  });
  assert.equal(readback.booth, boothB);
  assert.equal(verifyReceipt(receipt).edition.number, 17);
});

test('替换到位后新申请改用替换册，且跨午夜仍按始发日保留旧车号', () => {
  const { ledger, booth } = catalog();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-4', [boothA])));
  ledger.ingestBulletin(encodeBulletin(replacement('EV-REP-4', 'EV-REC-4', [boothA])));
  const status = ledger.statusAt(issuer, 17, boothA);
  assert.equal(status.status, 'active');
  assert.equal(status.replacementEvent, 'EV-REP-4');
  const effective = booth.effectiveForDay(issuer, boothA, cutover);
  assert.equal('gap' in effective, false);
  if (!('gap' in effective)) {
    assert.equal(effective.source, 'replacement');
    assert.equal(effective.publication.key.number, 18);
  }
  const night = booth.findForBooth(boothA, windowAt(cutover));
  assert.equal(night.entries[0].printedLabel, 'Q011');
  assert.equal(night.entries[0].origin, oldLast);
  assert.equal(night.entries[0].edition.number, 17);
  const following = booth.findForBooth(boothA, windowAt(cutover + 1));
  assert.equal(following.entries[0].printedLabel, 'A011');
  assert.equal(following.entries[0].edition.number, 18);
});

test('重复投递幂等，乱序投递不改变已确认的历史顺序', () => {
  const recallBytes = encodeBulletin(recall('EV-REC-5', [boothA]));
  const replaceBytes = encodeBulletin(replacement('EV-REP-5', 'EV-REC-5', [boothA]));
  const ledger = new Ledger();
  const first = ledger.ingestBulletin(recallBytes);
  const repeated = ledger.ingestBulletin(recallBytes);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.sequence, first.sequence);
  assert.equal(ledger.size, 1);
  ledger.ingestBulletin(replaceBytes);
  ledger.ingestBulletin(replaceBytes);
  assert.equal(ledger.size, 2);
  const headAfter = ledger.head;

  const outOfOrder = new Ledger();
  assert.throws(() => outOfOrder.ingestBulletin(Buffer.from(replaceBytes)), /撤回事件尚未登记/);

  const clean = new Ledger();
  clean.ingestBulletin(Buffer.from(recallBytes));
  clean.ingestBulletin(Buffer.from(replaceBytes));
  clean.ingestBulletin(Buffer.from(recallBytes));
  clean.ingestBulletin(Buffer.from(replaceBytes));
  assert.equal(clean.head, headAfter);
  assert.equal(clean.size, 2);
});

test('同事件编号投递不同字节被拒绝，历史保持不变', () => {
  const ledger = new Ledger();
  const bytes = encodeBulletin(recall('EV-REC-6', [boothA]));
  ledger.ingestBulletin(bytes);
  // 头部布局：magic(4)+version(1)+kind(1)+摘要(32)，公告体从 38 开始。
  const bodyStart = 4 + 1 + 1 + 32;
  const forged = Buffer.from(bytes);
  forged[forged.length - 1] ^= 0x0f;
  digest(forged.subarray(bodyStart)).copy(forged, 6);
  assert.throws(() => ledger.ingestBulletin(forged), /公告事件编号投递了不同字节/);
  assert.equal(ledger.size, 1);
});

test('替换必须回应已登记撤回、范围被撤回覆盖且摘要同链', () => {
  const ledger = new Ledger();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-7', [boothA])));
  assert.throws(
    () => ledger.ingestBulletin(encodeBulletin(replacement('EV-REP-7', 'UNKNOWN', [boothA]))),
    /撤回事件尚未登记/,
  );
  const wrongDigest = replacement('EV-REP-7B', 'EV-REC-7', [boothA], newBytes(),
    encodeEdition({ ...earlier(), number: 16 }));
  assert.throws(() => ledger.ingestBulletin(encodeBulletin(wrongDigest)), /撤回摘要与原撤回公告不符/);
  const outsideScope = replacement('EV-REP-7C', 'EV-REC-7', [boothB]);
  assert.throws(() => ledger.ingestBulletin(encodeBulletin(outsideScope)), /范围必须落在撤回/);
});

test('通配撤回覆盖所有展台，分馆替换只恢复自己那一段', () => {
  const { ledger, booth } = catalog();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-8', allScopes)));
  assert.equal(ledger.statusAt(issuer, 17, boothA).status, 'recalled');
  assert.equal(ledger.statusAt(issuer, 17, boothB).status, 'recalled');
  ledger.ingestBulletin(encodeBulletin(replacement('EV-REP-8', 'EV-REC-8', [boothA])));
  assert.equal(ledger.statusAt(issuer, 17, boothA).status, 'active');
  assert.equal(ledger.statusAt(issuer, 17, boothB).status, 'recalled');
  assert.throws(
    () => booth.makeHandover('H-8', boothB, oldLast, { ...lightSelection(), destination: boothB }),
    /撤回材料不能再签发|撤回空缺/,
  );
});

test('交接可按冻结时点回读，时点之后的公告不会改写当时结论', () => {
  const { ledger, booth } = catalog();
  const { readback } = booth.makeHandover('H-9', boothB, oldLast, {
    ...lightSelection(), destination: boothB,
  });
  assert.equal(readback.statusAtHandover.status, 'missing');
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-9', [boothB])));
  ledger.ingestBulletin(encodeBulletin(replacement('EV-REP-9', 'EV-REC-9', [boothB])));
  const atHandover = ledger.statusAt(issuer, 17, boothB, readback.sequence);
  assert.equal(atHandover.status, 'missing');
  const now = ledger.statusAt(issuer, 17, boothB);
  assert.equal(now.status, 'active');
  const replayed = ledger.readback('H-9');
  assert.deepEqual(replayed.statusAtHandover, atHandover);
  assert.equal(replayed.receiptDigest, readback.receiptDigest);
});

test('撤回空缺中的展台不能登记交接，撤回前已确认交接保留', () => {
  const { ledger, booth } = catalog();
  const before = booth.makeHandover('H-9A', boothA, oldLast, lightSelection());
  assert.equal(before.readback.sequence, 1);
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-9B', [boothA])));
  assert.throws(() => booth.makeHandover('H-9C', boothA, oldLast, lightSelection()), /撤回材料不能再签发/);
  const stillThere = ledger.readback('H-9A');
  assert.equal(stillThere.receiptDigest, before.readback.receiptDigest);
});

test('台账日志可导出重放，篡改链头或记录都会被发现', () => {
  const { ledger, booth } = catalog();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-10', [boothA])));
  ledger.ingestBulletin(encodeBulletin(replacement('EV-REP-10', 'EV-REC-10', [boothA])));
  booth.makeHandover('H-10', boothB, oldLast, { ...lightSelection(), destination: boothB });
  const journal = ledger.exportJournal();
  const restored = Ledger.importJournal(Buffer.from(journal));
  assert.equal(restored.head, ledger.head);
  assert.equal(restored.size, ledger.size);
  assert.equal(restored.statusAt(issuer, 17, boothA).status, 'active');
  assert.equal(restored.readback('H-10').receiptDigest, ledger.readback('H-10').receiptDigest);

  const tamperedHead = Buffer.from(journal);
  tamperedHead[10] ^= 1;
  assert.throws(() => Ledger.importJournal(tamperedHead), /哈希链/);

  const tamperedRecord = Buffer.from(journal);
  tamperedRecord[tamperedRecord.length - 5] ^= 1;
  assert.throws(() => Ledger.importJournal(tamperedRecord), /哈希链|摘要不符|checksum/);
});

test('替换册不覆盖的时段仍然显示没有可发的有效新册', () => {
  const { ledger, booth } = catalog();
  const shortStart = cutover + 2;
  const shortEdition = later();
  const shortReplacement = encodeEdition({
    ...shortEdition, starts: shortStart,
    services: shortEdition.services.map(service => ({ ...service, firstDay: shortStart })),
  });
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-11', [boothA])));
  ledger.ingestBulletin(
    encodeBulletin(replacement('EV-REP-11', 'EV-REC-11', [boothA], shortReplacement)),
  );
  const gapDay = booth.effectiveForDay(issuer, boothA, cutover);
  assert.equal('gap' in gapDay && gapDay.gap, true);
  const covered = booth.effectiveForDay(issuer, boothA, cutover + 2);
  assert.equal('gap' in covered, false);
});

test('同展台重复撤回被拒绝，但不同展台可各自撤回同一版次', () => {
  const ledger = new Ledger();
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-12', [boothA])));
  assert.throws(
    () => ledger.ingestBulletin(encodeBulletin(recall('EV-REC-12B', [boothA, boothB]))),
    /重复撤回/,
  );
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-12C', [boothB])));
  assert.equal(ledger.statusAt(issuer, 17, boothA).status, 'recalled');
  assert.equal(ledger.statusAt(issuer, 17, boothB).status, 'recalled');
});

test('交接件字节可从台账取回并独立通过离线核验', () => {
  const { ledger, booth } = catalog();
  const { receipt, readback } = booth.makeHandover('H-13', boothB, oldLast, {
    ...lightSelection(), destination: boothB,
  });
  const stored = ledger.receiptOf('H-13');
  assert.deepEqual(stored, receipt);
  assert.equal(verifyReceipt(stored).receiptFingerprint, readback.receiptDigest);
});

test('同号但内容修正的替换册能接管原发布版次', () => {
  const { ledger, booth } = catalog();
  const correctedEdition = later();
  const relabeled = { ...correctedEdition.services[0], label: 'B011' };
  const corrected = encodeEdition({
    ...correctedEdition,
    services: [relabeled, ...correctedEdition.services.slice(1)],
  });
  ledger.ingestBulletin(encodeBulletin(recall('EV-REC-14', [boothA])));
  ledger.ingestBulletin(
    encodeBulletin(replacement('EV-REP-14', 'EV-REC-14', [boothA], corrected)),
  );
  const view = booth.viewForBooth(boothA);
  const labels = view.all(newKey).map(row => row.frame.service.label);
  assert.ok(labels.includes('B011'));
  const found = booth.findForBooth(boothA, windowAt(cutover + 1));
  assert.equal(found.entries[0].printedLabel, 'B011');
});
