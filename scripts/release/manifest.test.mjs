import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { formatManifestLine, isSafeArtifactPath, parseManifest, parseManifestLine } from "../lib/release-manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const isWindows = process.platform === "win32";
const FORMAT_MODULE = path.join(ROOT, "scripts", "release", "manifest-format.ps1");

function powershell(script, args) {
  return spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "release", script), ...args],
    {
      cwd: ROOT,
      encoding: "utf8"
    }
  );
}

/**
 * 临时 harness（跑完即删）：dot-source 真实的 manifest-format.ps1，按 mode 逐行调用
 * format / parse，输出与 JS 侧同构的 `|` 分隔行，用于逐字段比对两端判定。
 * 不能用 `node ... | powershell` 管道：PS 5.1 的 stdin 编码会把中文路径打乱。
 */
const HARNESS = `
$ErrorActionPreference = 'Stop'
. '__MODULE__'
$mode = $args[0]
$rows = [System.IO.File]::ReadAllLines($args[1])
if ($mode -eq 'format') {
    foreach ($row in $rows) {
        $cols = $row -split ([char]9)
        try { Write-Output (Format-ManifestLine -Hash $cols[0] -Size $cols[1] -Version $cols[2] -RelativePath $cols[3]) }
        catch { Write-Output 'ERROR' }
    }
    exit 0
}
$index = 0
foreach ($row in $rows) {
    $p = Parse-ManifestLine -Line $row
    $hash = ''
    $size = ''
    $version = ''
    $rel = ''
    $safe = ''
    if ($p.Kind -eq 'Entry') {
        $hash = $p.Entry.Hash
        $size = [string]$p.Entry.Size
        $version = $p.Entry.Version
        $rel = $p.Entry.Rel
        if (Test-SafeArtifactPath -RelativePath $p.Entry.Rel) { $safe = 'true' } else { $safe = 'false' }
    }
    elseif ($p.Kind -eq 'Comment') { $version = $p.Version }
    Write-Output ("{0}|{1}|{2}|{3}|{4}|{5}|{6}" -f $index, $p.Kind, $hash, $size, $version, $rel, $safe)
    $index++
}
`;

function runHarness(mode, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vela-manifest-harness-"));
  try {
    const script = path.join(dir, "harness.ps1");
    const input = path.join(dir, "rows.txt");
    fs.writeFileSync(script, HARNESS.replace("__MODULE__", FORMAT_MODULE));
    fs.writeFileSync(input, `${rows.join("\n")}\n`);
    const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, mode, input], {
      cwd: ROOT,
      encoding: "utf8"
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout
      .replace(/\r/g, "")
      .split("\n")
      .filter((line) => line.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** JS 侧对一行的判定（与 harness 的 7 个字段一一对应）。 */
function jsVerdict(line) {
  const parsed = parseManifestLine(line);
  const row = { kind: "Malformed", hash: "", size: "", version: "", rel: "", safe: "" };
  if (parsed.blank) row.kind = "Blank";
  else if (parsed.comment) {
    row.kind = "Comment";
    row.version = parseManifest(line).version;
  } else if (parsed.entry) {
    row.kind = "Entry";
    row.hash = parsed.entry.hash;
    row.size = String(parsed.entry.size);
    row.version = parsed.entry.version;
    row.rel = parsed.entry.rel;
    row.safe = isSafeArtifactPath(parsed.entry.rel) ? "true" : "false";
  }
  return row;
}

function renderVerdict(index, row) {
  return [index, row.kind, row.hash, row.size, row.version, row.rel, row.safe].join("|");
}

describe("release manifest 行格式（JS 契约）", () => {
  it("写入与解析往返；路径是行尾字段（可含空格）", () => {
    const line = formatManifestLine({
      hash: "a".repeat(64),
      size: 123,
      version: "0.4.4",
      rel: "nsis/Focus Desk_0.4.4_x64-setup.exe"
    });
    const parsed = parseManifestLine(line);
    assert.equal(parsed.entry.rel, "nsis/Focus Desk_0.4.4_x64-setup.exe");
    assert.equal(parsed.entry.size, 123);
    assert.equal(parsed.entry.version, "0.4.4");
  });

  it("拒绝越界路径与坏哈希", () => {
    assert.throws(() => formatManifestLine({ hash: "x", size: 1, version: "1", rel: "a.exe" }));
    assert.throws(() => formatManifestLine({ hash: "a".repeat(64), size: 1, version: "1", rel: "../a.exe" }));
    assert.throws(() => formatManifestLine({ hash: "a".repeat(64), size: 1, version: "1", rel: "C:/a.exe" }));
  });

  it("整份清单：头版本 / 注释 / 坏行", () => {
    const text = [
      "# version:   0.4.4",
      "# format: x",
      "",
      "bad line",
      formatManifestLine({ hash: "b".repeat(64), size: 2, version: "0.4.4", rel: "msi/a.msi" })
    ].join("\n");
    const r = parseManifest(text);
    assert.equal(r.version, "0.4.4");
    assert.equal(r.entries.length, 1);
    assert.deepEqual(r.malformed, ["bad line"]);
  });
});

describe("release manifest（PowerShell 真实脚本行为，快速回归）", () => {
  it("sum → verify 通过；篡改 / 多余产物必须失败", { skip: !isWindows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vela-manifest-"));
    try {
      fs.mkdirSync(path.join(dir, "nsis"));
      const exe = path.join(dir, "nsis", "Vela_0.4.4_x64-setup.exe");
      fs.writeFileSync(exe, Buffer.from("release-binary-fixture"));
      const manifest = path.join(dir, "SHA256SUMS");

      const sum = powershell("sum.ps1", ["-BundleDir", dir, "-OutFile", manifest]);
      assert.equal(sum.status, 0, sum.stderr || sum.stdout);
      const text = fs.readFileSync(manifest, "utf8");
      const parsed = parseManifest(text);
      assert.equal(parsed.malformed.length, 0);
      assert.equal(parsed.entries.length, 1);
      assert.equal(parsed.entries[0].rel, "nsis/Vela_0.4.4_x64-setup.exe");

      const ok = powershell("verify.ps1", ["-ArtifactDir", dir, "-Manifest", manifest]);
      assert.equal(ok.status, 0, ok.stderr || ok.stdout);

      const buf = fs.readFileSync(exe);
      buf[0] ^= 0xff;
      fs.writeFileSync(exe, buf);
      const tampered = powershell("verify.ps1", ["-ArtifactDir", dir, "-Manifest", manifest]);
      assert.equal(tampered.status, 1, "篡改后 verify 必须非零退出");

      fs.writeFileSync(exe, Buffer.from("release-binary-fixture"));
      fs.writeFileSync(path.join(dir, "nsis", "extra.exe"), Buffer.from("extra"));
      const extra = powershell("verify.ps1", ["-ArtifactDir", dir, "-Manifest", manifest]);
      assert.equal(extra.status, 1, "清单外的多余安装产物必须失败");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const FIXTURE_ROWS = [
  `${"a".repeat(64)}  123  0.4.4  nsis/Vela_0.4.4_x64-setup.exe`,
  // 大写哈希 + 含空格的路径：两端都归一化为小写，路径整体作为行尾字段
  `${"A".repeat(64)}  42  0.4.4  msi/Vela 0.4.4 x64 en-US.msi`,
  // 制表符分隔同样合法（正则 [ \t]+）
  `${"c".repeat(64)}\t9\t0.4.5\tnsis/tsv-setup.exe`,
  `${"b".repeat(62)}  1  0.4.4  nsis/a.exe`,
  `${"a".repeat(64)}  abc  0.4.4  nsis/a.exe`,
  `${"z".repeat(64)}  1  0.4.4  nsis/a.exe`,
  `${"a".repeat(64)}  -1  0.4.4  nsis/a.exe`,
  `${"a".repeat(64)}  7  0.4.4`,
  `${"a".repeat(64)}  7  0.4.4  ../evil.exe`,
  `${"a".repeat(64)}  7  0.4.4  nsis/../../evil.exe`,
  `${"a".repeat(64)}  7  0.4.4  C:/evil.exe`,
  `${"a".repeat(64)}  7  0.4.4  /abs/evil.exe`,
  "",
  "   ",
  "# version:   0.4.4",
  "# format:    <sha256>  <size-bytes>  <version>  <relative-path>",
  "garbage line"
];

describe("release manifest 跨语言一致性（manifest-format.ps1 ↔ release-manifest.mjs）", () => {
  it("坏行（字段缺失 / 路径越界 / 半截哈希 / 大写哈希）两端判定逐字段一致", { skip: !isWindows }, () => {
    const psRows = runHarness("parse", FIXTURE_ROWS);
    assert.equal(psRows.length, FIXTURE_ROWS.length, psRows.join("\n"));
    FIXTURE_ROWS.forEach((line, i) => {
      assert.equal(psRows[i], renderVerdict(i, jsVerdict(line)), `第 ${i + 1} 行两端判定不一致：${line}`);
    });
  });

  it("Format-ManifestLine 逐行等于 JS formatManifestLine（含拒绝路径越界 / 坏哈希）", { skip: !isWindows }, () => {
    const entries = [
      { hash: "A".repeat(64), size: 123, version: "0.4.4", rel: "nsis/Focus Desk_0.4.4_x64-setup.exe" },
      { hash: "c".repeat(64), size: 0, version: "0.4.5", rel: "msi/Vela 0.4.5 x64 en-US.msi" },
      { hash: "d".repeat(64), size: 11843978, version: "0.4.5", rel: "nsis/x64-setup.exe" },
      { hash: "e".repeat(64), size: 1, version: "0.4.5", rel: "../evil.exe" },
      { hash: "not-a-hash", size: 1, version: "0.4.5", rel: "nsis/a.exe" }
    ];
    const psRows = runHarness(
      "format",
      entries.map((e) => [e.hash, String(e.size), e.version, e.rel].join("\t"))
    );
    assert.equal(psRows.length, entries.length, psRows.join("\n"));
    entries.forEach((entry, i) => {
      let expected;
      try {
        expected = formatManifestLine(entry);
      } catch {
        expected = "ERROR";
      }
      assert.equal(psRows[i].trim(), expected, `第 ${i + 1} 条格式不一致：${entry.rel}`);
    });
  });

  it("verify.ps1 拒绝坏清单（exit 2），大写哈希按小写接受（exit 0）", { skip: !isWindows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vela-manifest-verify-"));
    try {
      fs.mkdirSync(path.join(dir, "nsis"));
      const payload = Buffer.from("release-binary-fixture");
      const rel = "nsis/Vela_0.4.4_x64-setup.exe";
      fs.writeFileSync(path.join(dir, "nsis", "Vela_0.4.4_x64-setup.exe"), payload);
      const hash = createHash("sha256").update(payload).digest("hex");
      const size = payload.length;
      const manifest = path.join(dir, "SHA256SUMS");
      const write = (lines) => fs.writeFileSync(manifest, `${lines.join("\n")}\n`);
      const verify = () => powershell("verify.ps1", ["-ArtifactDir", dir, "-Manifest", manifest]);
      const header = "# version:   0.4.4";

      write([header, formatManifestLine({ hash, size, version: "0.4.4", rel })]);
      const ok = verify();
      assert.equal(ok.status, 0, ok.stderr || ok.stdout);

      write([header, `${hash.toUpperCase()}  ${size}  0.4.4  ${rel}`]);
      const upper = verify();
      assert.equal(upper.status, 0, `大写哈希应归一化为小写后通过：${upper.stderr || upper.stdout}`);

      write([header, `${hash}  ${size}  0.4.4`]);
      assert.equal(verify().status, 2, "字段缺失（无路径）必须按清单损坏拒绝");

      write([header, `${hash}  ${size}  0.4.4  ../evil.exe`]);
      assert.equal(verify().status, 2, "路径越界必须按清单损坏拒绝");

      write([header, `${hash.slice(0, 62)}  ${size}  0.4.4  ${rel}`]);
      assert.equal(verify().status, 2, "半截哈希必须按清单损坏拒绝");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
