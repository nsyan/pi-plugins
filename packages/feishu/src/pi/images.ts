/**
 * 回放里的图片 → 飞书 image_key。
 *
 * 会话 JSONL 里图片是内联 base64（`{type:"image", data, mimeType}`），飞书卡片 markdown 只认
 * `![](img_v2_xxx)` 这种**本应用上传过**的 image_key，直接塞 base64 会被 CardKit 拒
 * （230099 / 200570）。所以回放渲染时先留 `__pi_img_<sha1>__` 占位符，发卡前在这里换成
 * 真 image_key。
 *
 * 缓存两层：
 *  - 进程内 Map（同一次 daemon 生命周期，最热路径）
 *  - 磁盘 ~/.pi/agent/feishu/images/<sha1>.json（daemon 重启后不必重传同一张图）
 * 上传失败不抛：占位符降级成「[图片上传失败]」，绝不能因为一张图让整页回放发不出去。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ImageUploader {
  /** base64 + mimeType → image_key；失败返回 undefined（调用方降级成文字） */
  upload(data: string, mimeType: string): Promise<string | undefined>;
}

export interface ImageKeyCacheOptions {
  /** 缓存目录（缺省 ~/.pi/agent/feishu/images） */
  dir?: string;
  /** 真正调飞书上传；缺省 = 不上传（测试/离线场景，占位符降级成文字） */
  upload?: (buf: Buffer, mimeType: string) => Promise<string | undefined>;
  log?: (msg: string) => void;
}

/** 内容 sha1：同一张图重复出现只传一次 */
export function imageHash(base64Data: string): string {
  return createHash("sha1").update(base64Data).digest("hex");
}

export class ImageKeyCache implements ImageUploader {
  #dir?: string;
  #upload?: ImageKeyCacheOptions["upload"];
  #log: (msg: string) => void;
  #mem = new Map<string, string>();
  /** 同一张图并发上传只发一次请求 */
  #inflight = new Map<string, Promise<string | undefined>>();

  constructor(opts: ImageKeyCacheOptions = {}) {
    this.#dir = opts.dir;
    this.#upload = opts.upload;
    this.#log = opts.log ?? (() => {});
  }

  async upload(data: string, mimeType: string): Promise<string | undefined> {
    const hash = imageHash(data);
    const mem = this.#mem.get(hash);
    if (mem) return mem;
    const onDisk = this.#readDisk(hash);
    if (onDisk) {
      this.#mem.set(hash, onDisk);
      return onDisk;
    }
    const running = this.#inflight.get(hash);
    if (running) return running;

    const task = (async () => {
      if (!this.#upload) return undefined;
      try {
        const key = await this.#upload(Buffer.from(data, "base64"), mimeType);
        if (!key) return undefined;
        this.#mem.set(hash, key);
        this.#writeDisk(hash, key);
        return key;
      } catch (e) {
        // 图片上传失败不该让整页回放挂掉：降级成文字，日志留痕
        this.#log(`image upload failed (${mimeType}, ${hash.slice(0, 8)}): ${(e as Error)?.message}`);
        return undefined;
      } finally {
        this.#inflight.delete(hash);
      }
    })();
    this.#inflight.set(hash, task);
    return task;
  }

  #readDisk(hash: string): string | undefined {
    if (!this.#dir) return undefined;
    const p = join(this.#dir, `${hash}.json`);
    if (!existsSync(p)) return undefined;
    try {
      const j = JSON.parse(readFileSync(p, "utf8"));
      return typeof j.imageKey === "string" ? j.imageKey : undefined;
    } catch {
      return undefined;
    }
  }

  #writeDisk(hash: string, imageKey: string): void {
    if (!this.#dir) return;
    try {
      mkdirSync(this.#dir, { recursive: true });
      writeFileSync(join(this.#dir, `${hash}.json`), `${JSON.stringify({ imageKey, at: new Date().toISOString() })}\n`, { mode: 0o600 });
    } catch (e) {
      this.#log(`image cache write failed: ${(e as Error)?.message}`);
    }
  }
}

/**
 * 把 markdown 里的 `__pi_img_<hash>__` 占位符换成真实 image_key。
 * `resolve` 返回 undefined 时降级成「[图片上传失败]」——绝不把占位符原样发给用户。
 */
export async function resolveImageTokens(
  text: string,
  tokens: string[],
  resolve: (hash: string) => Promise<string | undefined>,
): Promise<string> {
  let out = text;
  for (const hash of tokens) {
    const key = await resolve(hash);
    out = out.split(`__pi_img_${hash}__`).join(key ? `![图片](${key})` : "\\[图片上传失败\\]");
  }
  return out;
}
