import { compareEditions } from './catalog/transition.js';
import { survey, extractFrame } from './wire/projection.js';
import { EditionBook } from './catalog/edition-book.js';
import { readLocal, writeLocal } from './handover/files.js';
import { loadLedger, saveLedger } from './handover/ledger-store.js';
import {
  jsonLimit, parseJson, readEdition, readReceiptRequest, readTransition, readWindow,
  readRecallRequest, readReplaceRequest, readHandoverCommand, readStatusQuery,
} from './handover/input.js';
import { makeReceipt, receiptLimit, verifyReceipt } from './handover/receipt.js';
import { findJourneys } from './journey/display.js';
import { BoothCatalog } from './bulletin/booth-catalog.js';
import { bulletinKind, bulletinDigest, encodeBulletin, decodeBulletin } from './bulletin/bulletin.js';
import { hexDigest } from './wire/bytes.js';
import { inspectEdition, encodeEdition } from './wire/edition.js';
import { ExhibitFault, fail, limits } from './wire/types.js';

const help = `铁路展馆的离线展册工具
  pack <展册 JSON> <展册文件>
  inspect <展册文件>
  survey <展册文件>
  extract <展册文件> <行程编号> <输出帧文件>
  compare <换版 JSON> <旧展册文件> <新展册文件>
  find <查询 JSON> <展册文件> [另一展册文件...]
  make-receipt <请求 JSON> <展册文件> <交接件文件>
  verify-receipt <交接件文件>
  make-recall <撤回 JSON> <撤回公告文件>
  make-replace <替换 JSON> <替换公告文件>
  inspect-bulletin <公告文件>
  ingest-bulletin <台账文件> <公告文件>
  ledger-status <台账文件> <状态查询 JSON>
  booth-find <台账文件> <展台名称> <查询 JSON> <展册文件> [另一展册文件...]
  make-handover <台账文件> <交接 JSON> <展册目录...> --out <交接件文件>
  readback <台账文件> <交接事件编号>
  readback-receipt <台账文件> <交接事件编号> <输出交接件文件>
  ledger-export <台账文件> <导出日志文件>
日期可写成 YYYY-MM-DD 或自 2026 年 1 月 1 日起的天数。`;

function expect(args: string[], count: number): void {
  if (args.length !== count) {
    fail('invalid', '命令参数数量不符，使用 --help 查看用法');
  }
}

async function loadBook(paths: string[]): Promise<EditionBook> {
  if (paths.length === 0 || paths.length > 24) {
    fail('invalid', '查询需要 1 至 24 册');
  }
  const book = new EditionBook();
  for (const path of paths) {
    book.publish(await readLocal(path, limits.packetBytes));
  }
  return book;
}

function outFlag(args: string[]): { positional: string[]; out: string | undefined } {
  const positional: string[] = [];
  let out: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out') {
      const value = args[i + 1];
      if (value === undefined || out !== undefined) {
        fail('invalid', '--out 需要且只能指定一次输出路径');
      }
      out = value;
      i += 1;
    } else {
      positional.push(args[i] ?? fail('invalid', '参数解析失败'));
    }
  }
  return { positional, out: out ?? undefined };
}

async function execute(args: string[]): Promise<unknown> {
  const [command, ...inputs] = args;
  switch (command) {
    case 'pack': {
      expect(inputs, 2);
      const [path, destination] = inputs;
      const value = readEdition(parseJson(await readLocal(path, jsonLimit)));
      const bytes = encodeEdition(value);
      const publication = new EditionBook().publish(bytes);
      await writeLocal(destination, bytes);
      return publication;
    }
    case 'inspect':
      expect(inputs, 1);
      return inspectEdition(await readLocal(inputs[0], limits.packetBytes));
    case 'survey':
      expect(inputs, 1);
      return survey(await readLocal(inputs[0], limits.packetBytes));
    case 'extract': {
      expect(inputs, 3);
      const [path, service, destination] = inputs;
      const { bytes, ...evidence } = extractFrame(await readLocal(path, limits.packetBytes), { service });
      await writeLocal(destination, bytes);
      return evidence;
    }
    case 'compare': {
      expect(inputs, 3);
      const [path, ...editions] = inputs;
      const book = await loadBook(editions);
      const query = readTransition(parseJson(await readLocal(path, jsonLimit)));
      return compareEditions(book, query);
    }
    case 'find': {
      const [query, ...books] = inputs;
      const book = await loadBook(books);
      return findJourneys(book, readWindow(parseJson(await readLocal(query, jsonLimit))));
    }
    case 'make-receipt': {
      expect(inputs, 3);
      const [request, edition, destination] = inputs;
      const book = await loadBook([edition]);
      const bytes = makeReceipt(book, readReceiptRequest(parseJson(await readLocal(request, jsonLimit))));
      const proof = verifyReceipt(bytes);
      await writeLocal(destination, bytes);
      return proof;
    }
    case 'verify-receipt':
      expect(inputs, 1);
      return verifyReceipt(await readLocal(inputs[0], receiptLimit));
    case 'make-recall': {
      expect(inputs, 2);
      const [requestPath, destination] = inputs;
      const request = readRecallRequest(parseJson(await readLocal(requestPath, jsonLimit)));
      const bytes = encodeBulletin({ ...request, kind: bulletinKind.recall });
      const decoded = decodeBulletin(bytes);
      await writeLocal(destination, bytes);
      return { eventId: request.eventId, digest: bulletinDigest(bytes), kind: decoded.kind };
    }
    case 'make-replace': {
      expect(inputs, 2);
      const [requestPath, destination] = inputs;
      const request = readReplaceRequest(parseJson(await readLocal(requestPath, jsonLimit)));
      const edition = await readLocal(request.editionPath, limits.packetBytes);
      const inspection = inspectEdition(edition);
      const bytes = encodeBulletin({
        kind: bulletinKind.replace,
        eventId: request.eventId,
        target: request.target,
        scope: request.scope,
        respondsTo: request.respondsTo,
        recalledDigest: request.recalledDigest,
        edition,
        editionDigest: inspection.fingerprint,
      });
      await writeLocal(destination, bytes);
      return { eventId: request.eventId, digest: bulletinDigest(bytes), editionDigest: inspection.fingerprint };
    }
    case 'inspect-bulletin': {
      expect(inputs, 1);
      const bytes = await readLocal(inputs[0], receiptLimit);
      const bulletin = decodeBulletin(bytes);
      const common = {
        digest: bulletinDigest(bytes),
        eventId: bulletin.eventId,
        target: bulletin.target,
        scope: bulletin.scope,
      };
      if (bulletin.kind === bulletinKind.recall) {
        return { ...common, kind: 'recall', targetDigest: bulletin.targetDigest };
      }
      return {
        ...common, kind: 'replace',
        respondsTo: bulletin.respondsTo,
        recalledDigest: bulletin.recalledDigest,
        editionDigest: bulletin.editionDigest,
        editionHeader: inspectEdition(bulletin.edition).header,
      };
    }
    case 'ingest-bulletin': {
      expect(inputs, 2);
      const [ledgerPath, bulletinPath] = inputs;
      const ledger = await loadLedger(ledgerPath);
      const bytes = await readLocal(bulletinPath, receiptLimit);
      const result = ledger.ingestBulletin(bytes);
      await saveLedger(ledgerPath, ledger);
      return { ...result, ledgerHead: ledger.head, ledgerSize: ledger.size };
    }
    case 'ledger-status': {
      expect(inputs, 2);
      const [ledgerPath, queryPath] = inputs;
      const ledger = await loadLedger(ledgerPath);
      const query = readStatusQuery(parseJson(await readLocal(queryPath, jsonLimit)));
      return ledger.statusAt(query.issuer, query.number, query.booth, query.asOf ?? ledger.size);
    }
    case 'booth-find': {
      if (inputs.length < 4) {
        fail('invalid', 'booth-find 需要台账、展台、查询 JSON 和至少一册展册');
      }
      const [ledgerPath, booth, queryPath, ...bookPaths] = inputs;
      const ledger = await loadLedger(ledgerPath);
      const book = await loadBook(bookPaths);
      const catalog = new BoothCatalog(book, ledger);
      const query = readWindow(parseJson(await readLocal(queryPath, jsonLimit)));
      return catalog.findForBooth(booth, query);
    }
    case 'make-handover': {
      const { positional, out } = outFlag(inputs);
      if (positional.length < 3 || !out) {
        fail('invalid', 'make-handover 需要台账、交接 JSON、至少一册展册，并用 --out 指定交接件');
      }
      const [ledgerPath, commandPath, ...bookPaths] = positional;
      const ledger = await loadLedger(ledgerPath);
      const book = await loadBook(bookPaths);
      const command = readHandoverCommand(parseJson(await readLocal(commandPath, jsonLimit)));
      const catalog = new BoothCatalog(book, ledger);
      const { receipt, readback, verified } = catalog.makeHandover(
        command.eventId, command.booth, command.day, command.request,
      );
      await saveLedger(ledgerPath, ledger);
      await writeLocal(out, receipt);
      return { readback, receiptDigest: hexDigest(receipt), tickets: verified.tickets.length };
    }
    case 'readback': {
      expect(inputs, 2);
      const [ledgerPath, eventId] = inputs;
      const ledger = await loadLedger(ledgerPath);
      return ledger.readback(eventId);
    }
    case 'readback-receipt': {
      expect(inputs, 3);
      const [ledgerPath, eventId, destination] = inputs;
      const ledger = await loadLedger(ledgerPath);
      const bytes = ledger.receiptOf(eventId);
      await writeLocal(destination, bytes);
      return verifyReceipt(bytes);
    }
    case 'ledger-export': {
      expect(inputs, 2);
      const [ledgerPath, destination] = inputs;
      const ledger = await loadLedger(ledgerPath);
      await writeLocal(destination, ledger.exportJournal());
      return { records: ledger.size, head: ledger.head };
    }
    default:
      fail('invalid', '未找到此命令，使用 --help 查看用法');
  }
}

const args = process.argv.slice(2);
if (!args.length || args[0] === '--help') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await execute(args), null, 2));
  } catch (error) {
    const code = error instanceof ExhibitFault ? error.kind : 'io';
    const at = error instanceof ExhibitFault ? error.at : undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ code, message, ...(at === undefined ? {} : { at }) }));
    process.exitCode = 1;
  }
}
