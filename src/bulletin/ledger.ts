import { Reader, Writer, digest, digestSize, sameDigest } from '../wire/bytes.js';
import {
  allScopes, bulletinDigest, bulletinKind, decodeBulletin,
  type Bulletin, type RecallBulletin, type ReplaceBulletin,
} from './bulletin.js';
import { verifyReceipt, type ReceiptRequest } from '../handover/receipt.js';
import { boundedInt, day, fail, limits, readable, token } from '../wire/types.js';

const logMagic = Buffer.from('XLOG');
const logVersion = 1;
const recordKinds = Object.freeze({ bulletin: 1, handover: 2 });
const maximumBulletins = 256;
const maximumHandovers = 1024;
const maximumJournal = 64 * 1024 * 1024;
const genesis = digest(Buffer.alloc(0));
const receiptCap = limits.packetBytes + 28 * 1024;

interface BulletinEvent {
  readonly sequence: number;
  readonly bulletin: Bulletin;
  readonly raw: Buffer;
  readonly digest: string;
  readonly scopes: ReadonlySet<string> | typeof allScopes;
}

interface HandoverEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly booth: string;
  readonly request: ReceiptRequest;
  readonly receipt: Buffer;
  readonly receiptDigest: string;
  readonly day: number;
}

export interface EditionStatus {
  readonly issuer: string;
  readonly number: number;
  readonly status: 'active' | 'recalled' | 'missing';
  readonly reason: string | null;
  readonly recallEvent: string | null;
  readonly replacementEvent: string | null;
  readonly replacementDigest: string | null;
}

export interface HandoverReadback {
  readonly sequence: number;
  readonly eventId: string;
  readonly booth: string;
  readonly day: number;
  readonly edition: { readonly issuer: string; readonly number: number };
  readonly receiptDigest: string;
  readonly statusAtHandover: EditionStatus;
}

export interface IngestResult {
  readonly sequence: number;
  readonly eventId: string;
  readonly repeated: boolean;
}

type OrderEntry =
  | { readonly kind: 'bulletin'; readonly event: BulletinEvent }
  | { readonly kind: 'handover'; readonly event: HandoverEvent };

function editionKeyOf(issuer: string, number: number): string {
  return `${issuer}/${number}`;
}

function matches(scopes: ReadonlySet<string> | typeof allScopes, booth: string): boolean {
  return scopes === allScopes || scopes.has(booth);
}

function eventScopes(bulletin: Bulletin): ReadonlySet<string> | typeof allScopes {
  if (bulletin.scope === allScopes) {
    return allScopes;
  }
  return new Set(bulletin.scope);
}

export class Ledger {
  private readonly bulletins = new Map<string, BulletinEvent>();
  private readonly handovers = new Map<string, HandoverEvent>();
  private readonly eventIds = new Set<string>();
  private readonly order: OrderEntry[] = [];
  private sequenceCounter = 0;
  private chain: Buffer = genesis;

  get size(): number {
    return this.sequenceCounter;
  }

  get head(): string {
    return this.chain.toString('hex');
  }

  listBulletins(): readonly { sequence: number; bulletin: Bulletin; digest: string }[] {
    return this.order
      .filter((entry): entry is { kind: 'bulletin'; event: BulletinEvent } => entry.kind === 'bulletin')
      .map(entry => ({ sequence: entry.event.sequence, bulletin: entry.event.bulletin, digest: entry.event.digest }));
  }

  bulletinRaw(eventId: string): Buffer {
    token(eventId, '公告事件编号');
    const event = this.bulletins.get(eventId);
    if (!event) {
      fail('missing', '找不到指定公告事件');
    }
    return Buffer.from(event.raw);
  }

  private nextSequence(): number {
    this.sequenceCounter += 1;
    return this.sequenceCounter;
  }

  private idClash(eventId: string): void {
    if (this.eventIds.has(eventId)) {
      fail('conflict', '事件编号已用于另一条不同内容的来件');
    }
  }

  private targetEvents(issuer: string, number: number): BulletinEvent[] {
    const key = editionKeyOf(issuer, number);
    return this.order
      .filter((entry): entry is { kind: 'bulletin'; event: BulletinEvent } => entry.kind === 'bulletin')
      .map(entry => entry.event)
      .filter(event => editionKeyOf(event.bulletin.target.issuer, event.bulletin.target.number) === key);
  }

  private scopeClash(events: BulletinEvent[], scope: ReadonlySet<string> | typeof allScopes): boolean {
    return events.some(event => {
      if (event.scopes === allScopes || scope === allScopes) {
        return true;
      }
      const eventScopes = event.scopes;
      return [...scope].some(booth => eventScopes.has(booth));
    });
  }

  private validateBulletin(bulletin: Bulletin, scopes: ReadonlySet<string> | typeof allScopes, sameTarget: BulletinEvent[]): void {
    const sameKind = sameTarget.filter(event => event.bulletin.kind === bulletin.kind);
    if (this.scopeClash(sameKind, scopes)) {
      fail('conflict', bulletin.kind === bulletinKind.recall
        ? '同一展台对同一版次不能重复撤回'
        : '同一展台对同一版次不能重复替换');
    }
    if (bulletin.kind === bulletinKind.recall) {
      const recall = bulletin as RecallBulletin;
      if (recall.targetDigest.length !== digestSize * 2) {
        fail('invalid', '撤回目标摘要长度不正确');
      }
      return;
    }
    const replacement = bulletin as ReplaceBulletin;
    const recallEvent = this.bulletins.get(replacement.respondsTo);
    if (!recallEvent || recallEvent.bulletin.kind !== bulletinKind.recall) {
      fail('missing', '替换公告回应的撤回事件尚未登记');
    }
    const recall = recallEvent.bulletin as RecallBulletin;
    if (recall.target.issuer !== replacement.target.issuer
        || recall.target.number !== replacement.target.number) {
      fail('mismatch', '替换公告与撤回公告针对的版次不一致');
    }
    if (recall.targetDigest !== replacement.recalledDigest) {
      fail('mismatch', '替换登记的撤回摘要与原撤回公告不符');
    }
    if (!this.scopeClash([recallEvent], scopes)) {
      fail('invalid', '替换范围必须落在撤回公告覆盖的展台内');
    }
  }

  ingestBulletin(bytes: Buffer): IngestResult {
    const bulletin = decodeBulletin(bytes);
    const fingerprint = bulletinDigest(bytes);
    const known = this.bulletins.get(bulletin.eventId);
    if (known) {
      if (known.digest !== fingerprint) {
        fail('conflict', '相同公告事件编号投递了不同字节');
      }
      return { sequence: known.sequence, eventId: bulletin.eventId, repeated: true };
    }
    this.idClash(bulletin.eventId);
    if (this.bulletins.size >= maximumBulletins) {
      fail('limit', '台账可登记的撤回公告已达上限');
    }
    const sameTarget = this.targetEvents(bulletin.target.issuer, bulletin.target.number);
    const scopes = eventScopes(bulletin);
    this.validateBulletin(bulletin, scopes, sameTarget);
    return this.appendBulletin(bulletin, Buffer.from(bytes), fingerprint, scopes);
  }

  private appendBulletin(
    bulletin: Bulletin, raw: Buffer, fingerprint: string, scopes: ReadonlySet<string> | typeof allScopes,
  ): IngestResult {
    const sequence = this.nextSequence();
    const event: BulletinEvent = { sequence, bulletin, raw, digest: fingerprint, scopes };
    this.bulletins.set(bulletin.eventId, event);
    this.eventIds.add(bulletin.eventId);
    this.order.push({ kind: 'bulletin', event });
    this.chain = digest(Buffer.concat([this.chain, this.bulletinRecord(raw)]));
    return { sequence, eventId: bulletin.eventId, repeated: false };
  }

  private replayBulletin(raw: Buffer): IngestResult {
    const bulletin = decodeBulletin(raw);
    const fingerprint = bulletinDigest(raw);
    const known = this.bulletins.get(bulletin.eventId);
    if (known) {
      if (known.digest !== fingerprint) {
        fail('checksum', '日志内同一事件编号存在不同字节');
      }
      return { sequence: known.sequence, eventId: bulletin.eventId, repeated: true };
    }
    return this.appendBulletin(bulletin, Buffer.from(raw), fingerprint, eventScopes(bulletin));
  }

  private bulletinRecord(raw: Buffer): Buffer {
    return new Writer(maximumJournal).u8(recordKinds.bulletin).u32(raw.length).push(raw).finish();
  }

  private handoverPayload(event: HandoverEvent): Buffer {
    return new Writer(maximumJournal)
      .text(event.eventId, 24)
      .text(event.booth, 96)
      .u16(event.day)
      .text(event.request.edition.issuer, 24)
      .u32(event.request.edition.number)
      .u32(event.receipt.length).push(event.receipt)
      .finish();
  }

  private handoverRecord(event: HandoverEvent): Buffer {
    const payload = this.handoverPayload(event);
    return new Writer(maximumJournal).u8(recordKinds.handover).u32(payload.length).push(payload).finish();
  }

  recordHandover(eventId: string, booth: string, dayValue: number, request: ReceiptRequest, receiptBytes: Buffer): HandoverReadback {
    token(eventId, '交接事件编号');
    readable(booth, '领用展台', 96);
    day(dayValue);
    const known = this.handovers.get(eventId);
    if (known) {
      if (known.receiptDigest !== digest(receiptBytes).toString('hex')
          || known.booth !== booth || known.day !== dayValue) {
        fail('conflict', '相同交接事件编号对应不同交接内容');
      }
      return this.readback(eventId);
    }
    this.idClash(eventId);
    if (this.handovers.size >= maximumHandovers) {
      fail('limit', '台账可登记的交接已达上限');
    }
    const status = this.boothResolution(request.edition.issuer, booth);
    if (status.status === 'recalled') {
      fail('conflict', `版次在该展台处于撤回空缺，不能签发新展签：${status.reason ?? ''}`);
    }
    return this.appendHandover(eventId, booth, dayValue, request, Buffer.from(receiptBytes));
  }

  private appendHandover(
    eventId: string, booth: string, dayValue: number, request: ReceiptRequest, receiptBytes: Buffer,
  ): HandoverReadback {
    const sequence = this.nextSequence();
    const event: HandoverEvent = {
      sequence, eventId, booth, request,
      receipt: receiptBytes,
      receiptDigest: digest(receiptBytes).toString('hex'),
      day: dayValue,
    };
    this.handovers.set(eventId, event);
    this.eventIds.add(eventId);
    this.order.push({ kind: 'handover', event });
    this.chain = digest(Buffer.concat([this.chain, this.handoverRecord(event)]));
    return this.readback(eventId);
  }

  private effectiveEvents(issuer: string, number: number, booth: string, asOf: number): BulletinEvent[] {
    return this.targetEvents(issuer, number)
      .filter(event => event.sequence <= asOf && matches(event.scopes, booth));
  }

  statusAt(issuer: string, number: number, booth: string, asOf = this.sequenceCounter): EditionStatus {
    token(issuer, '发布单位');
    boundedInt(number, 1, 0xffffffff, '版次');
    readable(booth, '展台名称', 96);
    boundedInt(asOf, 0, this.sequenceCounter, '交接时点');
    const events = this.effectiveEvents(issuer, number, booth, asOf);
    const recall = events.find(event => event.bulletin.kind === bulletinKind.recall);
    const replacement = events.find(event => event.bulletin.kind === bulletinKind.replace);
    if (recall && !replacement) {
      return {
        issuer, number, status: 'recalled',
        reason: '只收到撤回，替换未到位，该时段没有可发的有效新册',
        recallEvent: recall.bulletin.eventId, replacementEvent: null, replacementDigest: null,
      };
    }
    if (recall && replacement) {
      const replace = replacement.bulletin as ReplaceBulletin;
      return {
        issuer, number, status: 'active', reason: null,
        recallEvent: recall.bulletin.eventId,
        replacementEvent: replacement.bulletin.eventId,
        replacementDigest: replace.editionDigest,
      };
    }
    if (replacement) {
      return {
        issuer, number, status: 'active', reason: null,
        recallEvent: null, replacementEvent: replacement.bulletin.eventId,
        replacementDigest: (replacement.bulletin as ReplaceBulletin).editionDigest,
      };
    }
    // 该版次本身没有公告：保持 missing，不继承其他版次的撤回链，避免换版日误判。
    return {
      issuer, number, status: 'missing', reason: '该展台此时点没有关于此版次的公告',
      recallEvent: null, replacementEvent: null, replacementDigest: null,
    };
  }

  /**
   * 展台级别的撤回链：跨该发布单位的所有版次，找出影响该展台的撤回/替换。
   * 用于在换版日把挂在旧版次上的公告映射到当日生效的新版次。
   */
  private issuerResolution(issuer: string, booth: string, asOf: number, number: number): EditionStatus {
    const chain = this.order
      .filter((entry): entry is { kind: 'bulletin'; event: BulletinEvent } => entry.kind === 'bulletin')
      .map(entry => entry.event)
      .filter(event => event.sequence <= asOf
        && event.bulletin.target.issuer === issuer
        && matches(event.scopes, booth));
    const recall = chain.find(event => event.bulletin.kind === bulletinKind.recall);
    const replacement = chain.find(event => event.bulletin.kind === bulletinKind.replace);
    if (recall && !replacement) {
      return {
        issuer, number, status: 'recalled',
        reason: '只收到撤回，替换未到位，该时段没有可发的有效新册',
        recallEvent: recall.bulletin.eventId, replacementEvent: null, replacementDigest: null,
      };
    }
    if (replacement) {
      const replace = replacement.bulletin as ReplaceBulletin;
      return {
        issuer, number, status: 'active', reason: null,
        recallEvent: recall?.bulletin.eventId ?? null,
        replacementEvent: replacement.bulletin.eventId,
        replacementDigest: replace.editionDigest,
      };
    }
    return {
      issuer, number, status: 'missing', reason: '该展台此时点没有关于此版次的公告',
      recallEvent: null, replacementEvent: null, replacementDigest: null,
    };
  }

  /** 展台在某时点对某发布单位的整体撤回链状态。 */
  boothResolution(issuer: string, booth: string, asOf = this.sequenceCounter): EditionStatus {
    token(issuer, '发布单位');
    readable(booth, '展台名称', 96);
    boundedInt(asOf, 0, this.sequenceCounter, '交接时点');
    return this.issuerResolution(issuer, booth, asOf, 0);
  }

  readback(eventId: string): HandoverReadback {
    token(eventId, '交接事件编号');
    const event = this.handovers.get(eventId);
    if (!event) {
      fail('missing', '找不到指定交接事件');
    }
    const status = this.statusAt(
      event.request.edition.issuer, event.request.edition.number, event.booth, event.sequence,
    );
    return {
      sequence: event.sequence,
      eventId: event.eventId,
      booth: event.booth,
      day: event.day,
      edition: { ...event.request.edition },
      receiptDigest: event.receiptDigest,
      statusAtHandover: status,
    };
  }

  receiptOf(eventId: string): Buffer {
    token(eventId, '交接事件编号');
    const event = this.handovers.get(eventId);
    if (!event) {
      fail('missing', '找不到指定交接事件');
    }
    return Buffer.from(event.receipt);
  }

  listHandovers(booth?: string): HandoverReadback[] {
    if (booth !== undefined) {
      readable(booth, '展台名称', 96);
    }
    return this.order
      .filter((entry): entry is { kind: 'handover'; event: HandoverEvent } => entry.kind === 'handover')
      .map(entry => entry.event)
      .filter(event => booth === undefined || event.booth === booth)
      .map(event => this.readback(event.eventId));
  }

  exportJournal(): Buffer {
    const writer = new Writer(maximumJournal);
    writer.push(logMagic).u8(logVersion).u32(this.sequenceCounter).push(this.chain);
    for (const entry of this.order) {
      if (entry.kind === 'bulletin') {
        writer.push(this.bulletinRecord(entry.event.raw));
      } else {
        writer.push(this.handoverRecord(entry.event));
      }
    }
    return writer.finish();
  }

  static importJournal(bytes: Buffer): Ledger {
    if (bytes.length > maximumJournal) {
      fail('limit', '交接日志大于允许大小');
    }
    const outer = new Reader(bytes);
    outer.magic(logMagic);
    outer.version(logVersion);
    const count = boundedInt(outer.u32(), 0, maximumBulletins + maximumHandovers, '日志记录数');
    const expectedHead = outer.take(digestSize);
    const ledger = new Ledger();
    for (let index = 0; index < count; index += 1) {
      const kind = outer.u8();
      const length = boundedInt(outer.u32(), 1, maximumJournal, '日志记录长度');
      const record = outer.take(length);
      const reader = new Reader(record);
      if (kind === recordKinds.bulletin) {
        const raw = Buffer.from(reader.take(reader.remaining));
        reader.end();
        ledger.replayBulletin(raw);
      } else if (kind === recordKinds.handover) {
        const eventId = token(reader.text('交接事件编号', 24), '交接事件编号');
        const booth = readable(reader.text('领用展台', 96), '领用展台');
        const dayValue = day(reader.u16());
        const issuer = token(reader.text('发布单位', 24), '发布单位');
        const number = boundedInt(reader.u32(), 1, 0xffffffff, '版次');
        const receiptLength = boundedInt(reader.u32(), 1, receiptCap, '交接件长度');
        const receipt = Buffer.from(reader.take(receiptLength));
        reader.end();
        const verified = verifyReceipt(receipt);
        if (verified.edition.issuer !== issuer || verified.edition.number !== number) {
          fail('mismatch', '日志记录的版次与交接件内容不符');
        }
        const request: ReceiptRequest = {
          edition: { issuer, number },
          destination: verified.destination,
          selections: verified.tickets.map(ticket => ({
            service: ticket.stableService,
            origin: ticket.origin,
            boardAt: ticket.boarding.stopIndex,
            leaveAt: ticket.alighting.stopIndex,
          })),
        };
        ledger.replayHandover(eventId, booth, dayValue, request, receipt);
      } else {
        fail('invalid', '日志含未定义的记录种类');
      }
    }
    outer.end();
    if (!sameDigest(expectedHead, Buffer.from(ledger.chain))) {
      fail('checksum', '交接日志哈希链与冻结链头不符，日志已被改动');
    }
    return ledger;
  }

  private replayHandover(
    eventId: string, booth: string, dayValue: number, request: ReceiptRequest, receipt: Buffer,
  ): HandoverReadback {
    const known = this.handovers.get(eventId);
    if (known) {
      if (known.receiptDigest !== digest(receipt).toString('hex')) {
        fail('checksum', '日志内同一交接事件存在不同字节');
      }
      return this.readback(eventId);
    }
    return this.appendHandover(eventId, booth, dayValue, request, receipt);
  }
}
