import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { block, lineOf, rel, stripComments, walk } from "./source.mjs";

const newlines = (s) => s.split("\n").length;

describe("stripComments", () => {
  it("TS：行注释 / 块注释抹空但保留换行与长度", () => {
    const src = 'const a = 1; // 行注释\n/* 块注释\n第二行 */\nconst b = "// 字符串里的不是注释";\n';
    const out = stripComments(src, "ts");
    assert.equal(out.length, src.length);
    assert.equal(newlines(out), newlines(src));
    assert.ok(out.includes("const a = 1;"));
    assert.ok(out.includes('"// 字符串里的不是注释"'));
    assert.ok(!out.includes("行注释"));
    assert.ok(!out.includes("块注释"));
  });

  it("TS：正则里的 // 与 {} 不被当成注释 / 结构", () => {
    const src = "const re = /a\\/\\/b{2}/g; // 真注释\nconst t = `模板 // 不是注释`;\n";
    const out = stripComments(src, "ts");
    assert.ok(out.includes("/a\\/\\/b{2}/g"));
    assert.ok(out.includes("`模板 // 不是注释`"));
    assert.ok(!out.includes("真注释"));
  });

  it("Rust：嵌套块注释 / 原始字符串 / 字符字面量 / 生命周期", () => {
    const src = [
      "/* 外 /* 内 */ 仍注释 */",
      'let s = r#"// 不是注释 { }"#;',
      "let c = 'x';",
      "fn f<'a>(x: &'a str) {} // 真注释",
      'let q = "// 字符串";'
    ].join("\n");
    const out = stripComments(src, "rust");
    assert.equal(out.length, src.length);
    assert.ok(!out.includes("外"));
    assert.ok(out.includes('r#"// 不是注释 { }"#'));
    assert.ok(out.includes("'x'"));
    assert.ok(out.includes("fn f<'a>"));
    assert.ok(!out.includes("真注释"));
  });
});

describe("block", () => {
  const src = [
    "function outer() {",
    '  const s = "}";',
    "  const re = /}/;",
    "  // }",
    "  function inner() { return 1; }",
    "  return inner;",
    "}",
    "after();"
  ].join("\n");

  it("按锚点找配对花括号，跳过字符串 / 正则 / 注释", () => {
    const b = block(src, "function outer", { lang: "ts" });
    assert.ok(b);
    assert.ok(b.text.startsWith("{"));
    assert.ok(b.text.endsWith("}"));
    assert.ok(b.text.includes("function inner() { return 1; }"));
    assert.ok(!b.text.includes("after();"));
    assert.equal(lineOf(src, b.start), 1);
    assert.equal(lineOf(src, b.end), 7);
  });

  it("圆括号 / 方括号与缺失锚点", () => {
    const s = 'call(a, [1, 2], ")")';
    const p = block(s, "call", { lang: "ts", open: "(", close: ")" });
    assert.equal(p.text, '(a, [1, 2], ")")');
    assert.equal(block(s, "missing"), null);
  });

  it("Rust：原始字符串里的括号不参与配对", () => {
    const s = 'fn f() { let s = r#"{ }"#; if true { } }';
    const b = block(s, "fn f", { lang: "rust" });
    assert.equal(b.text, '{ let s = r#"{ }"#; if true { } }');
  });
});

describe("walk / rel", () => {
  it("按扩展名与排除目录递归枚举，rel 统一正斜杠", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vela-source-"));
    try {
      fs.mkdirSync(path.join(root, "sub"));
      fs.mkdirSync(path.join(root, "node_modules"));
      fs.writeFileSync(path.join(root, "a.ts"), "");
      fs.writeFileSync(path.join(root, "sub", "b.tsx"), "");
      fs.writeFileSync(path.join(root, "sub", "c.rs"), "");
      fs.writeFileSync(path.join(root, "node_modules", "skip.ts"), "");
      const files = walk(root, { ext: [".ts", ".tsx"] });
      assert.deepEqual(
        files.map((f) => rel(root, f)),
        ["a.ts", "sub/b.tsx"]
      );
      assert.equal(rel(root, path.join(root, "sub", "c.rs")), "sub/c.rs");
      assert.deepEqual(
        walk(root, { ext: [".rs"] }).map((f) => rel(root, f)),
        ["sub/c.rs"]
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
