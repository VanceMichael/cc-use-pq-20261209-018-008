import { contains, minutesPerDay, type DayRange } from '../catalog/calendar.js';
import { EditionBook, type EditionKey, type Publication } from '../catalog/edition-book.js';
import {
  findJourneys, describeJourney,
  type Window, type WindowResult, type JourneySelection, type SelectedJourney,
} from '../journey/display.js';
import { makeReceipt, verifyReceipt, type ReceiptRequest, type VerifiedReceipt } from '../handover/receipt.js';
import type { Ledger, EditionStatus, HandoverReadback } from './ledger.js';
import { allScopes, bulletinKind, type ReplaceBulletin } from './bulletin.js';
import { inspectEdition } from '../wire/edition.js';
import { fail, limits, readable, token } from '../wire/types.js';

export interface EffectiveEdition {
  readonly status: EditionStatus;
  readonly publication: Publication;
  readonly source: 'published' | 'replacement';
}

export interface GapNotice {
  readonly issuer: string;
  readonly number: number;
  readonly booth: string;
  readonly gap: true;
  readonly reason: string;
  readonly recallEvent: string;
}

export class BoothCatalog {
  constructor(
    private readonly book: EditionBook,
    private readonly ledger: Ledger,
  ) {}

  private replacementByDigest(issuer: string, digest: string): ReplaceBulletin {
    const found = this.ledger.listBulletins()
      .map(entry => entry.bulletin)
      .find(bulletin => bulletin.kind === bulletinKind.replace
        && bulletin.target.issuer === issuer
        && bulletin.editionDigest === digest);
    if (!found) {
      fail('missing', '替换展册未随公告保存，无法离线取得');
    }
    return found as ReplaceBulletin;
  }

  private publishReplacement(bulletin: ReplaceBulletin): { book: EditionBook; key: EditionKey; publication: Publication } {
    const book = new EditionBook();
    const publication = book.publish(Buffer.from(bulletin.edition));
    return { book, key: publication.key, publication };
  }

  /**
   * 撤回状态挂在被撤回的旧版次上；替换到位时返回替换公告携带的新版次。
   * 跨版次的展台撤回链由 ledger.boothResolution 统一解析。
   */
  effectiveForDay(issuer: string, booth: string, origin: number): EffectiveEdition | GapNotice {
    token(issuer, '发布单位');
    readable(booth, '展台名称', 96);
    const published = this.book.forDay(issuer, origin);
    if (!published) {
      fail('missing', '该演示日没有已发布的版次');
    }
    const status = this.ledger.boothResolution(issuer, booth);
    if (status.status === 'recalled') {
      return {
        issuer, number: published.key.number, booth, gap: true,
        reason: status.reason ?? '撤回后没有可发的有效新册',
        recallEvent: status.recallEvent ?? fail('invalid', '撤回状态缺少事件编号'),
      };
    }
    if (status.status === 'active' && status.replacementDigest) {
      const bulletin = this.replacementByDigest(issuer, status.replacementDigest);
      const { publication } = this.publishReplacement(bulletin);
      const period: DayRange = { starts: publication.starts, ends: publication.ends };
      if (!contains(period, origin)) {
        return {
          issuer, number: published.key.number, booth, gap: true,
          reason: '替换展册不覆盖该演示日，该时段没有可发的有效新册',
          recallEvent: status.recallEvent ?? fail('invalid', '撤回状态缺少事件编号'),
        };
      }
      return { status, publication, source: 'replacement' };
    }
    return { status, publication: published, source: 'published' };
  }

  private editionForDay(issuer: string, booth: string, origin: number): { key: EditionKey; book: EditionBook } {
    const effective = this.effectiveForDay(issuer, booth, origin);
    if ('gap' in effective) {
      fail('conflict', effective.reason);
    }
    if (effective.source === 'replacement') {
      const digest = effective.status.replacementDigest ?? fail('missing', '替换摘要缺失');
      const bulletin = this.replacementByDigest(issuer, digest);
      return this.publishReplacement(bulletin);
    }
    return { key: effective.publication.key, book: this.book };
  }

  viewForBooth(booth: string): EditionBook {
    readable(booth, '展台名称', 96);
    const view = new EditionBook();
    // 收集影响该展台的替换公告所携带的新版次（按 发布单位/版次 去重）。
    const carried = new Map<string, ReplaceBulletin>();
    for (const entry of this.ledger.listBulletins()) {
      if (entry.bulletin.kind !== bulletinKind.replace) {
        continue;
      }
      const bulletin = entry.bulletin as ReplaceBulletin;
      if (bulletin.scope !== allScopes && !bulletin.scope.includes(booth)) {
        continue;
      }
      const header = inspectEdition(bulletin.edition).header;
      carried.set(`${header.issuer}/${header.number}`, bulletin);
    }
    // 原始版次：若其版次键由替换公告接管，则跳过原件（撤回的旧册仍保留以重放跨夜车号）。
    for (const publication of this.book.list()) {
      if (carried.has(`${publication.key.issuer}/${publication.key.number}`)) {
        continue;
      }
      view.publish(this.book.source(publication.key));
    }
    // 替换公告携带的新版次作为独立版次加入视图。
    for (const bulletin of carried.values()) {
      view.publish(Buffer.from(bulletin.edition));
    }
    return view;
  }

  findForBooth(booth: string, query: Window): WindowResult {
    readable(booth, '展台名称', 96);
    const issuer = token(query.issuer, '发布单位');
    const lookBehind = Math.ceil(limits.maximumOffset / minutesPerDay);
    for (let origin = Math.max(0, query.earliest.day - lookBehind); origin <= query.latest.day; origin += 1) {
      const published = this.book.forDay(issuer, origin);
      if (!published) {
        continue;
      }
      const status = this.ledger.boothResolution(issuer, booth);
      if (status.status === 'recalled') {
        fail('conflict', status.reason ?? '该时段没有可发的有效新册');
      }
    }
    return findJourneys(this.viewForBooth(booth), query);
  }

  describeForBooth(booth: string, selection: JourneySelection): SelectedJourney {
    readable(booth, '展台名称', 96);
    const { book, key } = this.editionForDay(selection.edition.issuer, booth, selection.origin);
    return describeJourney(book, { ...selection, edition: key });
  }

  makeHandover(
    eventId: string,
    booth: string,
    dayValue: number,
    request: ReceiptRequest,
  ): { receipt: Buffer; readback: HandoverReadback; verified: VerifiedReceipt } {
    readable(booth, '展台名称', 96);
    const status = this.ledger.boothResolution(request.edition.issuer, booth);
    if (status.status === 'recalled') {
      fail('conflict', `撤回材料不能再签发：${status.reason ?? ''}`);
    }
    let activeBook: EditionBook = this.book;
    let activeKey: EditionKey = request.edition;
    if (status.status === 'active' && status.replacementDigest) {
      const bulletin = this.replacementByDigest(request.edition.issuer, status.replacementDigest);
      const replaced = this.publishReplacement(bulletin);
      activeBook = replaced.book;
      activeKey = replaced.key;
    }
    const receipt = makeReceipt(activeBook, { ...request, edition: activeKey });
    const readback = this.ledger.recordHandover(eventId, booth, dayValue, request, receipt);
    return { receipt, readback, verified: verifyReceipt(receipt) };
  }
}
