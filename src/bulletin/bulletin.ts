import { Reader, Writer, digest, digestSize, sameDigest } from '../wire/bytes.js';
import { inspectEdition } from '../wire/edition.js';
import { boundedInt, fail, limits, readable, token } from '../wire/types.js';

export const bulletinMagic = Buffer.from('XBUL');
const bulletinVersion = 1;
export const bulletinKind = Object.freeze({ recall: 1, replace: 2 });
export const allScopes = '*';
const maximumScopes = 24;
const overheadBytes = 6 + digestSize + 4 + 1 + 24 + 4 + 1 + 24;
export const bulletinLimit = limits.packetBytes + overheadBytes + digestSize;

interface BulletinBase {
  readonly eventId: string;
  readonly target: { readonly issuer: string; readonly number: number };
  readonly scope: readonly string[] | typeof allScopes;
}
export interface RecallBulletin extends BulletinBase {
  readonly kind: typeof bulletinKind.recall;
  readonly targetDigest: string;
}
export interface ReplaceBulletin extends BulletinBase {
  readonly kind: typeof bulletinKind.replace;
  readonly respondsTo: string;
  readonly recalledDigest: string;
  readonly edition: Buffer;
  readonly editionDigest: string;
}
export type Bulletin = RecallBulletin | ReplaceBulletin;

function checkedScope(scope: readonly string[] | typeof allScopes): readonly string[] | typeof allScopes {
  if (scope === allScopes) {
    return allScopes;
  }
  if (!Array.isArray(scope) || scope.length < 1 || scope.length > maximumScopes) {
    fail('invalid', `撤回范围需要是 1 至 ${maximumScopes} 个展台或通配范围`);
  }
  const seen = new Set<string>();
  for (const booth of scope) {
    readable(booth, '展台名称', 96);
    if (seen.has(booth)) {
      fail('invalid', '撤回范围中的展台重复');
    }
    seen.add(booth);
  }
  return [...scope];
}

function writeScope(writer: Writer, scope: readonly string[] | typeof allScopes): void {
  if (scope === allScopes) {
    writer.u8(0);
    return;
  }
  writer.u8(scope.length);
  for (const booth of scope) {
    writer.text(booth, 96);
  }
}

function readScope(reader: Reader): readonly string[] | typeof allScopes {
  const count = reader.u8();
  if (count === 0) {
    return allScopes;
  }
  boundedInt(count, 1, maximumScopes, '撤回范围数量');
  const scope: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const booth = readable(reader.text('展台名称', 96), '展台名称');
    if (seen.has(booth)) {
      fail('invalid', '撤回范围中的展台重复');
    }
    seen.add(booth);
    scope.push(booth);
  }
  return scope;
}

function checkDigest(value: string, label: string): Buffer {
  const bytes = Buffer.from(value, 'hex');
  if (bytes.length !== digestSize || !/^[0-9a-f]{64}$/.test(value)) {
    fail('invalid', `${label}应为 32 字节小写十六进制 SHA-256`);
  }
  return bytes;
}

export function encodeBulletin(input: Bulletin): Buffer {
  const kindValue = boundedInt(input.kind, 1, 2, '公告种类');
  const kind: 1 | 2 = kindValue === bulletinKind.recall ? bulletinKind.recall : bulletinKind.replace;
  const eventId = token(input.eventId, '公告事件编号');
  const issuer = token(input.target.issuer, '发布单位');
  const number = boundedInt(input.target.number, 1, 0xffffffff, '目标版次');
  const scope = checkedScope(input.scope);
  const body = new Writer(bulletinLimit - 5 - digestSize);
  body.text(eventId, 24).text(issuer, 24).u32(number);
  writeScope(body, scope);
  if (kind === bulletinKind.recall) {
    if (input.kind !== bulletinKind.recall) {
      fail('invalid', '公告种类与内容不符');
    }
    body.push(checkDigest(input.targetDigest, '撤回目标摘要'));
  } else {
    if (input.kind !== bulletinKind.replace || !Buffer.isBuffer(input.edition)) {
      fail('invalid', '替换公告需要携带完整展册字节');
    }
    token(input.respondsTo, '对应撤回事件编号');
    checkDigest(input.recalledDigest, '撤回原始摘要');
    const inspection = inspectEdition(input.edition);
    if (input.editionDigest !== inspection.fingerprint) {
      fail('checksum', '替换展册摘要与来件核验结果不符');
    }
    body.text(input.respondsTo, 24)
      .push(checkDigest(input.recalledDigest, '撤回原始摘要'))
      .u32(input.edition.length).push(input.edition);
  }
  const payload = body.finish();
  return new Writer(bulletinLimit)
    .push(bulletinMagic).u8(bulletinVersion).u8(kind).push(digest(payload)).push(payload)
    .finish();
}

export function decodeBulletin(bytes: Buffer): Bulletin {
  if (bytes.length > bulletinLimit) {
    fail('limit', '撤回来件大于允许大小');
  }
  const wrapper = new Reader(bytes);
  wrapper.magic(bulletinMagic);
  wrapper.version(bulletinVersion);
  const kindValue = boundedInt(wrapper.u8(), 1, 2, '公告种类');
  const kind: 1 | 2 = kindValue === bulletinKind.recall ? bulletinKind.recall : bulletinKind.replace;
  const expected = wrapper.take(digestSize);
  const bodyStart = wrapper.position;
  const payload = wrapper.take(wrapper.remaining);
  if (!sameDigest(expected, digest(payload))) {
    fail('checksum', '撤回来件摘要不符', bodyStart);
  }
  const reader = new Reader(payload, bodyStart);
  const eventId = token(reader.text('公告事件编号', 24), '公告事件编号');
  const issuer = token(reader.text('发布单位', 24), '发布单位');
  const number = boundedInt(reader.u32(), 1, 0xffffffff, '目标版次');
  const scope = readScope(reader);
  const target = { issuer, number };
  if (kind === bulletinKind.recall) {
    const targetDigest = reader.take(digestSize).toString('hex');
    reader.end();
    return { kind, eventId, target, scope, targetDigest };
  }
  const respondsTo = token(reader.text('对应撤回事件编号', 24), '对应撤回事件编号');
  const recalledDigest = reader.take(digestSize).toString('hex');
  const length = boundedInt(reader.u32(), 1, limits.packetBytes, '替换展册长度');
  const edition = Buffer.from(reader.take(length));
  reader.end();
  const inspection = inspectEdition(edition);
  return {
    kind, eventId, target, scope, respondsTo, recalledDigest,
    edition, editionDigest: inspection.fingerprint,
  };
}

export function bulletinDigest(bytes: Buffer): string {
  return digest(bytes).toString('hex');
}
