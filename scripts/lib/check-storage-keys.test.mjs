import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { classify, scan, scanText } from "../check-storage-keys.mjs";

/** 写一个临时仓库结构（root/src/...），返回 root。 */
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vela-storage-keys-"));
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, "src", rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}

const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe("scanText", () => {
  it("普通字符串 / 模板 / 裸前缀都算键", () => {
    assert.equal(scanText("src/x.ts", 'const a = "focus-desk.notes.abc";').length, 1);
    assert.equal(scanText("src/x.ts", "const a = `focus-desk.screen.${s}.widgets.view.v1`;").length, 1);
    assert.equal(scanText("src/x.ts", 'const a = "focus-desk.";').length, 1);
    assert.equal(scanText("src/x.ts", 'const a = "mirror:lastBaseline";').length, 1);
  });

  it("插值里带调用也能整条命中（窄正则的漏网点）", () => {
    const found = scanText("src/x.ts", "const a = `focus-desk.pomo-int-log.${new Date(t).getTime()}.${day}`;");
    assert.equal(found.length, 1);
    assert.match(found[0].message, /pomo-int-log/);
  });

  it("注释 / 事件名 / 进程名 / 正则源码 / 文案都不算键", () => {
    for (const code of [
      "// focus-desk.notes.abc",
      "/*\n * focus-desk.notes.abc\n */",
      'const a = "x"; // focus-desk.notes.abc',
      'const a = "focus-desk:gallery-changed";',
      'const a = "focus-desk.exe";',
      "const r = /^focus-desk\\.screen\\.\\d+\\.widgets\\./;",
      'const a = "所有 focus-desk.* 键";',
      'const a = "widget:views:0";'
    ]) {
      assert.equal(scanText("src/x.ts", code).length, 0, code);
    }
  });

  it("行号是 1 基且按源码行对齐（块注释不偏移）", () => {
    const found = scanText("src/x.ts", "/**\n * 文档\n */\nconst a = 1;\nconst b = `focus-desk.notes.${id}`;");
    assert.equal(found[0].line, 5);
  });

  it("mirror:* 的报错指向注册表常量", () => {
    const [v] = scanText("src/x.ts", 'const a = "mirror:lastBaseline";');
    assert.match(v.message, /MIRROR_BASELINE_KEY/);
  });
});

describe("classify", () => {
  const found = scanText("src/x.ts", 'const a = "focus-desk.notes.abc";');

  it("allowlist 文件（键注册表 / 备份收集）不报", () => {
    assert.equal(classify("src/lib/storage-keys.ts", found).violations.length, 0);
    assert.equal(classify("src/lib/local-backup.ts", found).violations.length, 0);
  });

  it("普通文件全报；空结果不报", () => {
    assert.equal(classify("src/feature/x.ts", found).violations.length, 1);
    assert.equal(classify("src/feature/x.ts", []).violations.length, 0);
  });
});

describe("scan（临时仓库）", () => {
  it("只扫 src 下的 ts/tsx，跳过测试文件与 allowlist", () => {
    const root = fixture({
      "a.ts": 'export const k = "focus-desk.notes.a";\n',
      "b.tsx": "export const k = `focus-desk.screen.${s}.dock.v1`;\n",
      "c.test.ts": 'export const k = "focus-desk.notes.c";\n',
      "d.spec.tsx": 'export const k = "focus-desk.notes.d";\n',
      "lib/storage-keys.ts": 'export const K = "focus-desk.notes.registry";\n',
      "lib/local-backup.ts": 'export const P = "focus-desk.";\n'
    });
    roots.push(root);
    const { violations } = scan(root);
    assert.deepEqual(
      violations.map((v) => `${v.file}:${v.line}`),
      ["src/a.ts:1", "src/b.tsx:1"]
    );
  });

  it("没有违规时给出 okMessage（退出码约定不变）", () => {
    const root = fixture({ "a.ts": "export const k = KEYS.notes;\n" });
    roots.push(root);
    const result = scan(root);
    assert.equal(result.violations.length, 0);
    assert.equal(result.okMessage, "lint:storage-keys: OK");
  });
});
