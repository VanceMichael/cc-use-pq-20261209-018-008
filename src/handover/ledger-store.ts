import { readLocal, writeLocal } from './files.js';
import { Ledger } from '../bulletin/ledger.js';

const ledgerCap = 64 * 1024 * 1024;

export async function loadLedger(path: string): Promise<Ledger> {
  let bytes: Buffer;
  try {
    bytes = await readLocal(path, ledgerCap);
  } catch (error) {
    if (error instanceof Error && /普通文件|no such file|ENOENT/.test(error.message)) {
      return new Ledger();
    }
    throw error;
  }
  if (bytes.length === 0) {
    return new Ledger();
  }
  return Ledger.importJournal(bytes);
}

export async function saveLedger(path: string, ledger: Ledger): Promise<void> {
  await writeLocal(path, ledger.exportJournal());
}
