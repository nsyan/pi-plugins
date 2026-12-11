import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MirrorCardStore } from "../src/core/mirror-cards";

const tmp = () => mkdtempSync(join(tmpdir(), "mirror-cards-"));

test("直播卡登记落盘：重启（新建实例）后还能拿到同一条 messageId", () => {
  const dir = tmp();
  try {
    const file = join(dir, "mirror-cards.json");
    new MirrorCardStore(file).set("oc_1", "/s/a.jsonl", "om_aaa");
    // 模拟 daemon 重启：全新实例读同一份文件
    const again = new MirrorCardStore(file);
    assert.equal(again.get("oc_1", "/s/a.jsonl"), "om_aaa");
    assert.equal(again.get("oc_1", "/s/b.jsonl"), undefined, "换绑到别的会话就不能再 patch 旧卡");
    assert.equal(again.get("oc_2", "/s/a.jsonl"), undefined);
    assert.match(readFileSync(file, "utf8"), /om_aaa/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prune：解绑的单聊连登记一起删（文件里也不留）", () => {
  const dir = tmp();
  try {
    const file = join(dir, "mirror-cards.json");
    const s = new MirrorCardStore(file);
    s.set("oc_1", "/s/a.jsonl", "om_1");
    s.set("oc_2", "/s/b.jsonl", "om_2");
    s.prune(new Set(["oc_1"]));
    assert.equal(s.get("oc_1", "/s/a.jsonl"), "om_1");
    assert.equal(s.get("oc_2", "/s/b.jsonl"), undefined);
    assert.equal(new MirrorCardStore(file).get("oc_2", "/s/b.jsonl"), undefined, "删除要落盘");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("文件不存在 / JSON 损坏：当空开始，不抛错（不能拖住 daemon 启动）", () => {
  const dir = tmp();
  try {
    const file = join(dir, "mirror-cards.json");
    assert.equal(new MirrorCardStore(file).get("oc_1", "/s/a.jsonl"), undefined);
    writeFileSync(file, "{ not json");
    const s = new MirrorCardStore(file);
    assert.equal(s.get("oc_1", "/s/a.jsonl"), undefined);
    s.set("oc_1", "/s/a.jsonl", "om_x"); // 坏文件也要能继续写
    assert.equal(new MirrorCardStore(file).get("oc_1", "/s/a.jsonl"), "om_x");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
