/**
 * ratchet.mjs 自测（node --test scripts/lib/ratchet.test.mjs）。
 *
 * 覆盖棘轮的四条口径：init 写全量、update 只收缩（新增即拒写）、
 * 基线缺失时 update 必须失败、新增违规可被识别；外加 current 为空时收缩到空。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  countCodec,
  countKey,
  diffRatchet,
  initRatchet,
  listCodec,
  presenceMap,
  readBaseline,
  splitCountKey,
  updateRatchet
} from "./ratchet.mjs";

function tmpFile(name = "baseline.json") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vela-ratchet-"));
  return path.join(dir, name);
}

function raw(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("init 写入全部当前项（集合基线，排序去重）", () => {
  const file = tmpFile();
  const result = initRatchet(file, presenceMap(["b", "a", "a", "c"]), listCodec);
  assert.deepEqual(result, { ok: true, count: 3 });
  assert.deepEqual(raw(file), ["a", "b", "c"]);
});

test("init 拒绝覆盖已存在的基线（损坏也算存在）", () => {
  const file = tmpFile();
  fs.writeFileSync(file, "[not json");
  const result = initRatchet(file, presenceMap(["a"]), listCodec);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exists");
  assert.equal(fs.readFileSync(file, "utf8"), "[not json");
});

test("update 只收缩：基线里的过期键被移除，不新增任何键", () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(["keep", "gone"]));
  const result = updateRatchet(file, presenceMap(["keep"]), listCodec);
  assert.equal(result.ok, true);
  assert.deepEqual(result.dropped, ["gone"]);
  assert.deepEqual(raw(file), ["keep"]);
});

test("update 拒绝扩张：current 有基线外的新键时不写盘", () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(["keep"]));
  const result = updateRatchet(file, presenceMap(["keep", "brand-new"]), listCodec);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "grow");
  assert.deepEqual(
    result.fresh.map((f) => f.key),
    ["brand-new"]
  );
  // 拒写：基线保持原样
  assert.deepEqual(raw(file), ["keep"]);
});

test("基线缺失时 update 报错而不是静默重建", () => {
  const file = tmpFile();
  const result = updateRatchet(file, presenceMap(["a"]), listCodec);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "missing");
  assert.equal(fs.existsSync(file), false);
});

test("current 为空时收缩到空基线", () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(["a", "b"]));
  const result = updateRatchet(file, new Map(), listCodec);
  assert.equal(result.ok, true);
  assert.equal(result.written, 0);
  assert.deepEqual(result.dropped, ["a", "b"]);
  assert.deepEqual(raw(file), []);
});

test("计数基线：新增/增多的文件×类型被识别为违规，减量不算", () => {
  const file = tmpFile();
  const codec = countCodec(["dur", "ease"], { normalizeKey: (k) => k.replace(/\\/g, "/") });
  fs.writeFileSync(
    file,
    JSON.stringify({
      "src/a.css": { dur: 2, ease: 0 },
      "src\\b.css": { dur: 1, ease: 1 }
    })
  );
  const baseline = readBaseline(file, codec);
  // 历史反斜杠键在读取侧归一化
  assert.equal(baseline.get(countKey("src/b.css", "ease")), 1);
  const current = new Map([
    [countKey("src/a.css", "dur"), 4], // 增多 → 违规
    [countKey("src/a.css", "ease"), 1], // 基线里为 0 → 违规
    [countKey("src/b.css", "dur"), 0 + 1], // 持平 → 允许
    [countKey("src/c.css", "delay"), 3] // 基线没有该文件 → 违规
  ]);
  const { fresh, kept } = diffRatchet(current, baseline);
  assert.deepEqual(
    fresh.map((f) => `${splitCountKey(f.key).join(":")} ${f.base}→${f.current}`),
    ["src/a.css:dur 2→4", "src/a.css:ease 0→1", "src/c.css:delay 0→3"]
  );
  assert.deepEqual([...kept.keys()], [countKey("src/b.css", "dur")]);
});

test("计数基线：收缩写盘保留文件结构并给缺失类型补 0", () => {
  const file = tmpFile();
  const codec = countCodec(["dur", "ease", "delay"]);
  fs.writeFileSync(file, JSON.stringify({ "src/a.css": { dur: 2, ease: 1, delay: 0 } }));
  const current = new Map([[countKey("src/a.css", "dur"), 1]]);
  const result = updateRatchet(file, current, codec);
  assert.equal(result.ok, true);
  assert.deepEqual(raw(file), { "src/a.css": { dur: 1, ease: 0, delay: 0 } });
});

test("读取损坏基线返回 null；strict 下抛错", () => {
  const file = tmpFile();
  fs.writeFileSync(file, "{oops");
  assert.equal(readBaseline(file, listCodec), null);
  assert.throws(() => readBaseline(file, listCodec, { strict: true }), /JSON/);
});
