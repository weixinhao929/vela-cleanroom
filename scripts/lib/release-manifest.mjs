/**
 * 发布清单（SHA256SUMS）行格式的 JS 侧契约。
 *
 * 格式此前只存在于 sum.ps1（写）与 verify.ps1（读）的字符串/正则里，唯一的
 * 行为验证在 90 分钟的 release-verify CI job。这里给出可复用的格式化 / 解析
 * 实现，并用快速测试直接驱动两个 PowerShell 脚本，锁住跨语言契约。
 */

/** 行格式：<sha256>  <size-bytes>  <version>  <relative-path>（路径是行尾字段）。 */
export const MANIFEST_FORMAT = "<sha256>  <size-bytes>  <version>  <relative-path>";

const LINE_RE = /^([0-9a-fA-F]{64})[ \t]+([0-9]+)[ \t]+(\S+)[ \t]+(.+?)[ \t]*$/;

/** 路径必须位于产物目录内：禁止绝对路径 / 盘符 / `..`。 */
export function isSafeArtifactPath(rel) {
  const norm = rel.replace(/\\/g, "/");
  return !norm.startsWith("/") && !/^[A-Za-z]:/.test(norm) && !norm.split("/").includes("..");
}

/** 生成一行（字段间两个空格，与 PowerShell 侧逐字一致）。 */
export function formatManifestLine({ hash, size, version, rel }) {
  const h = String(hash).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("hash 必须是 64 位十六进制");
  if (!Number.isInteger(size) || size < 0) throw new Error("size 必须是非负整数");
  if (!version || /\s/.test(version)) throw new Error("version 不能为空或含空白");
  if (!isSafeArtifactPath(rel)) throw new Error(`产物路径越界：${rel}`);
  return `${h}  ${size}  ${version}  ${rel}`;
}

/** 解析一行；注释 / 空行返回 { comment: true }，坏行返回 { malformed: true }。 */
export function parseManifestLine(line) {
  const trimmed = line.replace(/\r$/, "");
  if (!trimmed.trim()) return { blank: true };
  if (trimmed.startsWith("#")) return { comment: true, text: trimmed };
  const m = LINE_RE.exec(trimmed);
  if (!m) return { malformed: true, text: trimmed };
  return {
    entry: {
      hash: m[1].toLowerCase(),
      size: Number(m[2]),
      version: m[3],
      rel: m[4]
    }
  };
}

/** 解析整份清单：头部的 `# version:` 与全部条目 / 坏行。 */
export function parseManifest(text) {
  const entries = [];
  const malformed = [];
  let version = "";
  for (const line of text.split("\n")) {
    const parsed = parseManifestLine(line);
    if (parsed.comment) {
      const v = /^#\s*version:\s*(\S+)/.exec(parsed.text);
      if (v) version = v[1];
      continue;
    }
    if (parsed.malformed) malformed.push(parsed.text);
    else if (parsed.entry) entries.push(parsed.entry);
  }
  return { version, entries, malformed };
}
