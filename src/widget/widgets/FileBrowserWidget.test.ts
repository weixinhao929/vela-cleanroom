/**
 * 文件浏览小组件纯逻辑测试（B5/B6/B8/B9）：
 *  - displayFileName 三态（完整 / 去扩展名 / 仅图标）与 stripExt 边界；
 *  - sortEntries：目录前置、类型聚簇排序、别名感知的名称序；
 *  - 预览分类（图片 / 可文本预览）。
 */
import { describe, expect, it } from "vitest";
import {
  clampToRoot,
  crumbsOf,
  displayFileName,
  isImageFile,
  isTextPreviewable,
  isWithinRoot,
  normalizePath,
  sortEntries,
  stripExt,
  truncateCrumbs
} from "./FileBrowserWidget";

type Entry = { name: string; path: string; is_dir: boolean; size: number | null; modified: string | null };
const e = (name: string, is_dir = false): Entry => ({
  name,
  path: `C:/d/${name}`,
  is_dir,
  size: null,
  modified: null
});

describe("displayFileName / stripExt", () => {
  it("full 原样返回", () => {
    expect(displayFileName("终版_v3.docx", "full")).toBe("终版_v3.docx");
  });
  it("noext 去掉最后一个扩展名；无扩展名 / 点开头文件名不受影响", () => {
    expect(displayFileName("终版_v3.docx", "noext")).toBe("终版_v3");
    expect(displayFileName("README", "noext")).toBe("README");
    expect(displayFileName(".gitignore", "noext")).toBe(".gitignore");
    expect(stripExt("a.b.c.txt")).toBe("a.b.c");
  });
  it("noname 返回空串（仅图标）", () => {
    expect(displayFileName("x.png", "noname")).toBe("");
  });
});

describe("sortEntries", () => {
  it("目录始终在前（B9 前置不变式）", () => {
    const out = sortEntries([e("z.txt"), e("子目录", true), e("a.txt")], "name", "asc");
    expect(out[0].name).toBe("子目录");
  });
  it("type：扩展名聚簇，同扩展名内按名称（B9）", () => {
    const out = sortEntries([e("b.md"), e("a.png"), e("a.md"), e("z.png")], "type", "asc");
    expect(out.map((x) => x.name)).toEqual(["a.md", "b.md", "a.png", "z.png"]);
  });
  it("type 降序：扩展名倒排，组内名称也倒排", () => {
    const out = sortEntries([e("a.md"), e("b.png")], "type", "desc");
    expect(out.map((x) => x.name)).toEqual(["b.png", "a.md"]);
  });
  it("名称排序经 nameOf 别名感知（B8）", () => {
    const alias: Record<string, string> = { "C:/d/c.txt": "啊最前" };
    const nameOf = (x: Entry) => alias[x.path] ?? x.name;
    // c.txt 显示为「啊最前」，按显示名应排在 b.txt 之前。
    const out = sortEntries([e("b.txt"), e("c.txt")], "name", "asc", nameOf);
    expect(out.map((x) => x.name)).toEqual(["c.txt", "b.txt"]);
  });
});

describe("预览分类（B5）", () => {
  it("图片扩展名识别", () => {
    expect(isImageFile("a.PNG")).toBe(true);
    expect(isImageFile("a.mp4")).toBe(false);
  });
  it("文本预览白名单", () => {
    expect(isTextPreviewable("notes.md")).toBe(true);
    expect(isTextPreviewable("main.rs")).toBe(true);
    expect(isTextPreviewable("photo.jpg")).toBe(false);
    expect(isTextPreviewable("app.exe")).toBe(false);
  });
});

describe("面包屑收敛（truncateCrumbs）", () => {
  const segs = ["C:", "Users", "x", "Desktop", "工作"];
  it("未超保留段数：原样返回、不折叠", () => {
    expect(truncateCrumbs(segs.slice(0, 2), 2)).toEqual({ items: segs.slice(0, 2), truncated: false });
  });
  it("超段数：只留最后 keep 段并标记折叠", () => {
    expect(truncateCrumbs(segs, 2)).toEqual({ items: ["Desktop", "工作"], truncated: true });
    expect(truncateCrumbs(segs, 3)).toEqual({ items: ["x", "Desktop", "工作"], truncated: true });
  });
  it("keep 至少为 1（防呆）", () => {
    expect(truncateCrumbs(segs, 0)).toEqual({ items: ["工作"], truncated: true });
    expect(truncateCrumbs(["仅一段"], 0)).toEqual({ items: ["仅一段"], truncated: false });
  });
});

describe("路径归一与锁定根（F-02：clampToRoot / isWithinRoot / normalizePath）", () => {
  it("normalizePath：分隔符 / 尾分隔符 / 大小写归一", () => {
    expect(normalizePath("C:/Foo\\Bar/")).toBe("c:\\foo\\bar");
    expect(normalizePath("C:\\")).toBe("c:");
  });

  it("isWithinRoot：等于根 / 根内为真；`C:\\foo2` 不冒充根 `C:\\foo`", () => {
    expect(isWithinRoot("C:\\foo", "C:\\foo")).toBe(true);
    expect(isWithinRoot("C:\\foo\\bar", "C:\\foo")).toBe(true);
    expect(isWithinRoot("C:/FOO/BAR", "c:\\foo")).toBe(true);
    expect(isWithinRoot("C:\\foo2", "C:\\foo")).toBe(false);
    expect(isWithinRoot("C:\\other", "C:\\foo")).toBe(false);
  });

  it("clampToRoot：锁定态越界钳回根、null（桌面/goUp 逃逸）同样钳回；未锁定原样", () => {
    expect(clampToRoot("C:\\root\\sub", "C:\\root", true)).toBe("C:\\root\\sub");
    expect(clampToRoot("C:\\outside", "C:\\root", true)).toBe("C:\\root");
    expect(clampToRoot(null, "C:\\root", true)).toBe("C:\\root");
    expect(clampToRoot("C:\\outside", "C:\\root", false)).toBe("C:\\outside");
    expect(clampToRoot(null, "C:\\root", false)).toBe(null);
    expect(clampToRoot("C:\\outside", null, true)).toBe("C:\\outside");
  });
});

describe("面包屑 crumbsOf（F-08：UNC 种子段）", () => {
  it("空路径：单段根（rootLabel 渲染层传入）", () => {
    expect(crumbsOf(null, "桌面")).toEqual([{ name: "桌面", path: "" }]);
  });

  it("盘符路径：逐段累加", () => {
    expect(crumbsOf("C:\\Users\\x")).toEqual([
      { name: "C:", path: "C:" },
      { name: "Users", path: "C:\\Users" },
      { name: "x", path: "C:\\Users\\x" }
    ]);
  });

  it("UNC：\\server 为可导航种子段（此前丢前导反斜杠、首段变相对路径）", () => {
    expect(crumbsOf("\\\\server\\share\\docs")).toEqual([
      { name: "\\\\server", path: "\\\\server" },
      { name: "share", path: "\\\\server\\share" },
      { name: "docs", path: "\\\\server\\share\\docs" }
    ]);
    expect(crumbsOf("\\\\server")).toEqual([{ name: "\\\\server", path: "\\\\server" }]);
  });
});
