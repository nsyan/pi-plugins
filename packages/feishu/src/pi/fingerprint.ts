/**
 * 非协作写入检测（P0-C）：会话文件 (size, mtimeMs) 指纹。
 * 每次 prompt() 前比对「上次 flush 后记录值」；不一致 → resync（abort → dispose → 重 open → 重记基线）。
 * 边界（设计定案）：只能发现「上次 flush 后被写过」，发现不了「对方开着但未写」；
 * 首次打开无基线只能记录当前值放行——这一层是兜底，不是互斥锁。
 */
import { statSync } from "node:fs";
import { fingerprintEquals, fingerprintOf, type SessionFingerprint } from "../core/constants.js";

export type FingerprintCheck = "match" | "changed" | "unknown";

export class SessionFingerprints {
  #last = new Map<string, SessionFingerprint>();

  /** 读取当前指纹（不改变基线） */
  current(sessionPath: string): SessionFingerprint | undefined {
    try {
      return fingerprintOf(statSync(sessionPath));
    } catch {
      return undefined;
    }
  }

  /** 首次打开/重 open 后调用：以当前值为基线并放行 */
  capture(sessionPath: string): SessionFingerprint | undefined {
    const fp = this.current(sessionPath);
    if (fp) this.#last.set(sessionPath, fp);
    return fp;
  }

  /** prompt() 前检查：unknown=无基线（调用方 capture 后放行）；changed=需 resync */
  check(sessionPath: string): FingerprintCheck {
    const baseline = this.#last.get(sessionPath);
    if (!baseline) return "unknown";
    const nowFp = this.current(sessionPath);
    if (!nowFp) return "changed"; // 文件消失也视为异常
    return fingerprintEquals(baseline, nowFp) ? "match" : "changed";
  }

  /** 本轮 flush 后调用：基线推进到自己写入后的状态 */
  update(sessionPath: string): SessionFingerprint | undefined {
    return this.capture(sessionPath);
  }

  /** resync 重 open 时清掉旧基线（capture 重建） */
  forget(sessionPath: string): void {
    this.#last.delete(sessionPath);
  }
}
