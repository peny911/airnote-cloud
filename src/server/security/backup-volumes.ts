import crypto from 'node:crypto';

export const BACKUP_VOLUMES_REQUIRED = 'BACKUP_VOLUMES_REQUIRED';
const MiB = 1024 * 1024;

/** 把附件按体积贪心切分为若干卷，每卷附件原始字节合计不超过 maxBytes（单个超限附件独占一卷）。 */
export function planAttachmentVolumes<T extends { id: string; size_bytes: number }>(
  attachments: T[],
  maxBytes: number,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const att of attachments) {
    if (current.length > 0 && currentBytes + att.size_bytes > maxBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(att);
    currentBytes += att.size_bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** 同一份分卷导出的标识：由附件 ID 序列推导，附件变动后标识随之变化。 */
export function volumeSetId(attachmentIds: string[]): string {
  return crypto.createHash('sha256').update(attachmentIds.join('\n')).digest('hex').slice(0, 16);
}

/** 解析分卷阈值：显式 splitMb（5–200）优先，否则取实例配置（null 表示不限制）。 */
export function resolveVolumeLimit(splitMbRaw: string | undefined, configured: number | null | undefined): number | null {
  const splitMb = Number(splitMbRaw);
  if (splitMbRaw && Number.isFinite(splitMb) && splitMb > 0) {
    return Math.min(200, Math.max(5, Math.floor(splitMb))) * MiB;
  }
  return configured ?? null;
}
