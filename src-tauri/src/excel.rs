//! 课程表 Excel 读取：扫描所有工作表，返回"内容最多"的那张表交给前端做语义解析。
//!
//! 为什么解析放前端：网格式 / 清单式两种课表形态、列名同义词、周次单双周
//! 归一化全是纯字符串逻辑，放前端可以用 Vitest 覆盖；Rust 只负责把
//! xlsx/xls/ods（calamine）或 CSV（手写小解析器）可靠地变成 `Vec<Vec<String>>`。
//!
//! 鲁棒性：
//!  - 数值单元格整数化（"2" 而非 "2.0"），避免星期/节次匹配失败；
//!  - 日期/布尔/错误单元格都降级为字符串，任何单元格都不 panic；
//!  - 文件不存在 / 加密 / 非 Excel：返回中文错误，前端提示重新选择。

use std::fs::File;
use std::io::BufReader;

use calamine::{open_workbook_auto, Data, Reader};

use crate::command_result::{blocking_msg, CommandResult};

/// 读取 Excel 为字符串矩阵（课程表导入）。CSV 文件走简易解析。
///
/// 教务导出的工作簿常把封面 / 说明 / 汇总放在第一张表，真正的课表在后面的
/// 表里。这里扫描**所有**工作表，返回"非空单元格最多"的那一张——这样即使
/// 第一张是空白页也能正确读到课表，不再出现"导入后没识别到课程"。
///
/// calamine 会把全部工作表展开进内存，大文件在同步命令里会卡住主线程
/// （冻结所有 webview），因此 async + spawn_blocking。
///
/// 注：calamine 0.26 不支持 `.xlsb`（二进制工作簿），前端文件过滤器也不含
/// 该扩展；选择其它格式后若仍打不开会返回中文错误提示重新选择。
#[tauri::command]
pub async fn read_excel_sheet(
    window: tauri::Window,
    path: String,
) -> CommandResult<Vec<Vec<String>>> {
    crate::require_trusted(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("读取任务失败：{e}"))`）。
    blocking_msg(move || read_excel_sheet_blocking(&path)).await
}

/// 单元格总量上限（行 × 列展开后的字符串数才是真实内存规模）。
///
/// RS-01：**唯一口径**——单表准入与全簿累计配额都走本值（旧的独立
/// `MAX_SHEET_CELLS = 2_000_000` 单表阈值比全局上限大 4 倍，等于没设防）。
const MAX_CELLS: usize = 500_000;

/// 单元格配额（累计器）。纯逻辑、可单测。
///
/// RS-01：调用方在 `worksheet_range()` 拿到尺寸后、逐格 `cell_to_string()`
/// **之前**按剩余配额判定；装不下的表在展开前就被跳过（累计总量因此天然
/// 不超过上限）。旧实现要等所有表都 materialize 成 `Vec<Vec<String>>` 才
/// 统计总数，64MB 内的真实工作簿可先付出数百 MB 内存再被整体拒绝，长时间
/// 占满一个 blocking worker。
struct CellBudget {
    limit: usize,
    used: usize,
}

impl CellBudget {
    fn new(limit: usize) -> Self {
        Self { limit, used: 0 }
    }

    fn remaining(&self) -> usize {
        self.limit.saturating_sub(self.used)
    }

    /// 申请 `rows × cols` 个单元格；超出剩余配额返回 `None`（不扣减）。
    /// 乘法用 saturating：畸形表头声明超大维度时不会回绕成小值蒙混过关。
    fn try_reserve(&mut self, rows: usize, cols: usize) -> Option<usize> {
        let want = rows.saturating_mul(cols);
        if want > self.remaining() {
            return None;
        }
        self.used += want;
        Some(want)
    }

    /// 准入判定（`read_all_sheets` 用）：返回 false = 本表装不下、必须在
    /// 逐格转 String 之前跳过。
    fn admit(&mut self, rows: usize, cols: usize) -> bool {
        self.try_reserve(rows, cols).is_some()
    }
}

/// 超限错误文案（单一出处，前端按「过大」提示重新选择）。
fn too_many_cells() -> String {
    format!("表格数据量过大（超过 {} 万单元格）", MAX_CELLS / 10_000)
}

/// 一张工作表的字符串矩阵（行 × 列）。
type SheetRows = Vec<Vec<String>>;

/// 单元格在工作表 XML 里的平均占用量（`<c r="A1"><v>1</v></c>` ≈ 20 字节）。
///
/// P2-08：`worksheet_range()` 会把整表 materialize 成 `Range<Data>`，此前的
/// 预检阈值是「工作表 XML 解压后 64MB」，与 [`MAX_CELLS`] 差数倍——异常工作簿
/// 仍先付出数百 MB 内存才被拒。现在按 `XML 字节 / 本值` 估算单元格数，与
/// `MAX_CELLS` 同口径，在 `open_workbook_auto` 之前就拒绝。
const ESTIMATED_BYTES_PER_CELL: u64 = 20;

/// 工作表 XML 解压字节 → 估算单元格数（与 [`MAX_CELLS`] 同口径）。
fn estimated_cells_from_xml_bytes(xml_bytes: u64) -> usize {
    usize::try_from(xml_bytes / ESTIMATED_BYTES_PER_CELL).unwrap_or(usize::MAX)
}

/// 预检：估算单元格数超过 [`MAX_CELLS`] 即拒绝（一次分配都不做）。
fn check_estimated_cells(xml_bytes: u64) -> Result<usize, String> {
    let estimated = estimated_cells_from_xml_bytes(xml_bytes);
    if estimated > MAX_CELLS {
        log::warn!(
            "excel: worksheet xml uncompressed {xml_bytes} bytes ~= {estimated} cells exceeds {MAX_CELLS}; rejected before parsing"
        );
        return Err(too_many_cells());
    }
    Ok(estimated)
}

fn read_excel_sheet_blocking(path: &str) -> Result<Vec<Vec<String>>, String> {
    let lower = path.to_lowercase();
    if lower.ends_with(".csv") || lower.ends_with(".tsv") {
        return read_csv(path);
    }

    // 体积上限：上百 MB 的工作簿全量展开成字符串矩阵会长时间占满一个
    // blocking worker 并把内存放大数倍；课程表场景不可能需要这么大文件。
    if std::fs::metadata(path)
        .map_err(|e| format!("无法读取文件：{e}"))?
        .len()
        > 64 * 1024 * 1024
    {
        return Err("文件过大（超过 64MB）".to_string());
    }
    /* P2-08（RS-01 修复不完整）：配额判定此前在 `worksheet_range` **之后**——
    calamine 已经把整表 materialize 成 `Range<Data>`，装不下时内存早已付出
    （64MB 压缩包可膨胀到数百 MB）。JSON 的 xlsx 是 zip，工作表 XML 的
    **解压后**尺寸在中央目录里就有，打开前先按「解压字节 / ~20B」估算单元格
    数与 `MAX_CELLS` 同口径预检，超限直接拒绝，一次分配都不做。
    P2 解压炸弹补齐：预检还必须在 `open_workbook_auto` **之前**——calamine
    0.26 的 `Xlsx::new` 打开时无条件解压 sharedStrings/styles，ODS 同样要读
    content.xml，先 open 再预检等于把膨胀内存照付一遍（GB 级可直接 abort
    进程，桌面层一起没）。见 `precheck_workbook` 头注。 */
    precheck_workbook(path)?;
    let mut workbook = open_workbook_auto(path).map_err(|e| format!("无法打开文件：{e}"))?;
    // RS-01：配额随 `read_all_sheets` 逐表累减，不再在「全量展开之后」才统计。
    let mut budget = CellBudget::new(MAX_CELLS);
    let (sheets, skipped) = read_all_sheets(&mut workbook, &mut budget)?;
    finalize_sheets(sheets, skipped)
}

/// 表选择 + 被跳过表名的显式回传（纯逻辑，可单测）。
///
/// P2-08：任何工作表因配额被跳过都必须让前端看到表名——此前只在「全部表
/// 都被跳过」时拼一条错误，其余情况静默返回那张「能读但不是课表」的小表，
/// 用户从「没识别到课程」退化成「导入错表」。现在只要有表被跳过就返回带
/// 表名的错误，宁可不导入也不导入错的表。
fn finalize_sheets(
    sheets: Vec<SheetRows>,
    skipped: Vec<String>,
) -> Result<Vec<Vec<String>>, String> {
    if !skipped.is_empty() {
        let readable = sheets
            .iter()
            .filter(|rows| rows.iter().flatten().any(|c| !c.is_empty()))
            .count();
        return Err(skipped_sheets_error(&skipped, readable));
    }
    let best = sheets
        .into_iter()
        .max_by_key(|rows| rows.iter().flatten().filter(|c| !c.is_empty()).count())
        .filter(|rows| rows.iter().flatten().any(|c| !c.is_empty()));
    match best {
        Some(rows) => Ok(rows),
        None => Err("文件中没有可读取的课表".to_string()),
    }
}

/// 被跳过表名的错误文案（单一出处，表名必须出现在前端可见的错误里）。
fn skipped_sheets_error(skipped: &[String], readable: usize) -> String {
    let names = skipped.join("、");
    if readable == 0 {
        format!(
            "文件中没有可读取的课表（{} 张表因数据量超限被跳过：{names}）",
            skipped.len()
        )
    } else {
        format!(
            "为避免导入错误的表，已中止导入（{} 张表因数据量超限被跳过：{names}）。请在 Excel 中删除超大工作表后重试",
            skipped.len()
        )
    }
}

/// 工作簿内全部「会随打开/解析解压的 XML」的**解压后**字节数之和
/// （zip 中央目录里就有元数据，统计本身零解压成本）。
///
/// P2 解压炸弹修复的统计口径：calamine 打开 xlsx 时除工作表外还无条件读
/// sharedStrings/styles，ODS 则读 content.xml/styles.xml——只统计工作表的话，
/// 恶意包可以把膨胀体积全塞进这几个附件里绕过预检。因此：
///  - xlsx：`xl/worksheets/*.xml` + `xl/sharedStrings.xml` + `xl/styles.xml`；
///  - ods：`content.xml` + `styles.xml`（无 `xl/` 前缀，与 xlsx 条目不冲突）。
///
/// 读不出来（不是 zip / 目录损坏 / 没有任何被统计条目）时返回 `None`：预检
/// 只是省内存的提前拒绝，判定失败不应把「本来能读」的文件拦在门外——
/// `.xls`（OLE2 复合文档）与畸形包交给 calamine 报真实错误，真正的配额
/// 仍在 read_all_sheets。
fn workbook_xml_uncompressed_bytes(path: &str) -> Option<u64> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index_raw(i) else {
            continue;
        };
        let name = entry.name();
        let counted = (name.starts_with("xl/worksheets/") && name.ends_with(".xml"))
            || name == "xl/sharedStrings.xml"
            || name == "xl/styles.xml"
            || name == "content.xml"
            || name == "styles.xml";
        if counted {
            total = total.saturating_add(entry.size());
        }
    }
    (total > 0).then_some(total)
}

/// 打开工作簿前的 zip 预检（P2 解压炸弹修复）：**必须先于
/// `open_workbook_auto` 调用**——calamine 0.26 的 `Xlsx::new` 打开时无条件
/// 解压 sharedStrings/styles（已核对 crate 源码），ODS 的 content.xml 同理，
/// 64MB 压缩包可膨胀到 GB 级并 abort 进程（桌面层一起没）。超限在打开前
/// 按 [`MAX_CELLS`] 同口径直接拒绝，一次分配都不做。
///
/// 读不出 zip 结构时放行（`Ok`）：`.xls` / `.csv` / 畸形包不该被预检误伤，
/// 由 calamine 报真实错误。
fn precheck_workbook(path: &str) -> Result<(), String> {
    if let Some(xml_bytes) = workbook_xml_uncompressed_bytes(path) {
        check_estimated_cells(xml_bytes)?;
    }
    Ok(())
}

/// 遍历工作簿所有工作表，把每张表转成字符串矩阵。单表读取失败不致命。
///
/// RS-01：`worksheet_range` 之后立刻按 `budget` 的**剩余配额**判定——装不下
/// 的表**在逐格 `String` 分配之前**被跳过（教务导出常带整列引用的超大维度
/// 垃圾表，不该毒死整本课表），累计总量因此天然不超过 [`MAX_CELLS`]。
///
/// P2-08：跳过的表名一律回传给调用方（[`finalize_sheets`] 据此中止导入并
/// 在前端可见的错误里列出表名）——此前只 `continue`，用户拿到的是另一张
/// 「能读但不是课表」的小表，退化成静默导入错表。
fn read_all_sheets(
    workbook: &mut impl Reader<BufReader<File>>,
    budget: &mut CellBudget,
) -> Result<(Vec<SheetRows>, Vec<String>), String> {
    let names = workbook.sheet_names().to_vec();
    let mut out = Vec::new();
    let mut rejected: Vec<String> = Vec::new();
    for name in &names {
        match workbook.worksheet_range(name) {
            Ok(range) => {
                let (h, w) = range.get_size();
                if !budget.admit(h, w) {
                    rejected.push(name.clone());
                    log::warn!(
                        "excel: sheet `{name}` skipped: {h}x{w} exceeds remaining quota {}",
                        budget.remaining()
                    );
                    continue;
                }
                out.push(
                    range
                        .rows()
                        .map(|row| row.iter().map(cell_to_string).collect())
                        .collect(),
                );
            }
            Err(e) => log::warn!("excel: sheet `{name}` failed: {e:?}"),
        }
    }
    Ok((out, rejected))
}

fn cell_to_string(d: &Data) -> String {
    match d {
        Data::Empty => String::new(),
        Data::String(s) => s.trim().to_string(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            // 整数值的浮点表示去掉 ".0"，星期 "2" 才能被正则命中。
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                f.to_string()
            }
        }
        Data::Bool(b) => b.to_string(),
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{e}"),
    }
}

/// UTF-8 / GB18030 尝试的 CSV 读取（教务系统导出的 CSV 常是 GBK）。
/// 完整 RFC4180 状态机：支持引号包裹、引号转义，以及引号字段内换行
/// （多行单元格在课程表导出中很常见，不能按行切分）。
///
/// RS-02：`.csv/.tsv` 走独立分支、此前完全绕过 xlsx 的 `MAX_CELLS` 校验
/// （只有 64MB 字节上限），64MB 的 `,,,,` 文件可解析出约 3200 万单元格，
/// 后端内存暴涨且前端 `JSON.parse` 卡死。现在与 Excel 同一口径、同一
/// 常量：解析过程内累加字段数，越限立即返回错误。
fn read_csv(path: &str) -> Result<Vec<Vec<String>>, String> {
    // 体积上限：GB 级 CSV 全量进内存会长时间占满 worker 甚至 OOM。
    if std::fs::metadata(path)
        .map_err(|e| format!("无法读取文件：{e}"))?
        .len()
        > 64 * 1024 * 1024
    {
        return Err("文件过大（超过 64MB）".to_string());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("无法读取文件：{e}"))?;
    let text = decode_text(&bytes);
    let sep = if path.to_lowercase().ends_with(".tsv") {
        '\t'
    } else {
        ','
    };
    parse_csv(&text, sep, MAX_CELLS)
}

fn decode_text(bytes: &[u8]) -> String {
    /* R3-15：UTF-16 BOM 必须先分流。Excel「另存为 → Unicode 文本」写出的是
    UTF-16LE + BOM，英文内容按原始字节走 `from_utf8` 会**成功**（ASCII 码位
    的 <NUL> 是合法的 UTF-8 零字节），得到夹满 U+0000 的乱码；中文内容则
    `from_utf8` 失败后落到 GB18030，解出另一套乱码。两条都不报错。
    口径与 `files::read_url_target` 的 BOM 分流一致（系统生成的 UTF-16 文本
    走同一套判定）。 */
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE][..]) {
        let wide: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&wide);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF][..]) {
        let wide: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&wide);
    }
    // 去 UTF-8 BOM：否则首个表头单元格带着 \u{FEFF}，列名匹配全部失效。
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(bytes);
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    // GB18030（GBK 超集）按标准解码；汉字区位与 Unicode 非线性对应，
    // 必须用 encoding_rs，手写线性映射会解出错误汉字。
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.into_owned()
}

/// CSV/TSV 状态机。`max_cells` 与 Excel 侧的 `MAX_CELLS` 同值：
/// 每产出一个字段就记账，越限立即 `Err`——不等解析完再判（RS-02）。
fn parse_csv(text: &str, sep: char, max_cells: usize) -> Result<Vec<Vec<String>>, String> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut fields: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    // 累加字段数（含被丢弃的空行字段——界的是解析工作量，宁严不宽）。
    let mut cells: usize = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            match c {
                '"' => {
                    // "" 是转义的双引号；单独的 " 结束引用字段。
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        cur.push('"');
                    } else {
                        in_quotes = false;
                    }
                }
                '\r' => {}
                _ => cur.push(c),
            }
        } else if c == '"' {
            in_quotes = true;
        } else if c == sep {
            cells += 1;
            if cells > max_cells {
                return Err(too_many_cells());
            }
            fields.push(cur.trim().to_string());
            cur = String::new();
        } else if c == '\n' {
            cells += 1;
            if cells > max_cells {
                return Err(too_many_cells());
            }
            fields.push(cur.trim().to_string());
            cur = String::new();
            // 空行（不含引号跨行）跳过。
            if fields.len() > 1 || !fields.first().is_some_and(|f| f.is_empty()) {
                rows.push(std::mem::take(&mut fields));
            } else {
                fields.clear();
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.trim().is_empty() || !fields.is_empty() {
        cells += 1;
        if cells > max_cells {
            return Err(too_many_cells());
        }
        fields.push(cur.trim().to_string());
        if fields.len() > 1 || !fields.first().is_some_and(|f| f.is_empty()) {
            rows.push(fields);
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真实教务导出课表（src/widget/__fixtures__/my-schedule.xlsx）读取回归。
    /// 该文件为网格式：表头在第 8 行、A/B 列合并为节次列、单元格内含换行与
    /// 多门课。这里只锁定 Rust 侧「文件 → 字符串矩阵」这一环的关键特征，
    /// 语义解析由前端 timetable.test.ts 覆盖。
    #[test]
    fn reads_real_grid_schedule_fixture() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../src/widget/__fixtures__/my-schedule.xlsx"
        );
        let rows = read_excel_sheet_blocking(path).expect("样例课表应能读取");

        // 表头行：含 ≥3 个「星期X」。
        let header = rows
            .iter()
            .find(|r| r.iter().filter(|c| c.starts_with("星期")).count() >= 3)
            .expect("应存在星期表头行");
        assert!(header.iter().any(|c| c == "星期一"));
        assert!(header.iter().any(|c| c == "星期日"));

        // 节次标签行与课程单元格都应保留（含换行的多行文本不被截断）。
        let flat = rows.join_all();
        assert!(flat.contains("第1节-第2节"), "应保留节次行标签");
        assert!(flat.contains("电子测量原理"), "应保留课程名");
        assert!(flat.contains("4-8周"), "应保留周次信息");
        assert!(flat.contains("朝阳-实验楼-200"), "应保留地点信息");
    }

    /// 便于断言的扁平化辅助。
    trait JoinAll {
        fn join_all(&self) -> String;
    }
    impl JoinAll for Vec<Vec<String>> {
        fn join_all(&self) -> String {
            self.iter()
                .map(|r| r.join("\u{1}"))
                .collect::<Vec<_>>()
                .join("\u{2}")
        }
    }

    #[test]
    fn csv_parser_handles_quotes_and_newlines() {
        let rows = parse_csv("a,\"b,1\",c\n\"multi\nline\",y,z\n", ',', MAX_CELLS).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], vec!["a", "b,1", "c"]);
        assert_eq!(rows[1][0], "multi\nline");
    }

    // ---- R3-15：UTF-16 BOM 分支 ----

    fn utf16(bytes: &[u8], big_endian: bool) -> Vec<u8> {
        let mut out: Vec<u8> = Vec::new();
        out.extend_from_slice(if big_endian {
            &[0xFE, 0xFF]
        } else {
            &[0xFF, 0xFE]
        });
        let units: Vec<u16> = String::from_utf8_lossy(bytes).encode_utf16().collect();
        for u in units {
            let le = u.to_le_bytes();
            if big_endian {
                out.extend_from_slice(&[le[1], le[0]]);
            } else {
                out.extend_from_slice(&le);
            }
        }
        out
    }

    /// Excel「另存为 → Unicode 文本」的形态：UTF-16LE + BOM。修复前英文内容
    /// 会被 `from_utf8` 当成合法 UTF-8，得到夹满 U+0000 的乱码。
    #[test]
    fn decode_text_handles_utf16_boms() {
        for be in [false, true] {
            let raw = utf16("课程表,教师\n高数,张三\n".as_bytes(), be);
            let text = decode_text(&raw);
            assert!(
                !text.contains('\u{0}'),
                "UTF-16 不得解出 NUL 交织: {text:?}"
            );
            assert_eq!(text, "课程表,教师\n高数,张三\n", "be={be}");
        }
        // 无 BOM 的 UTF-8 / GB18030 分支保持原样。
        assert_eq!(decode_text(b"a,b\n1,2\n"), "a,b\n1,2\n");
        assert_eq!(decode_text(&[0xEFu8, 0xBB, 0xBF, b'a', b',']), "a,");
    }

    /// 端到端：UTF-16LE 的 CSV 走完整 `read_csv` 路径不退化成乱码矩阵。
    #[test]
    fn read_csv_parses_utf16_file() {
        let p = std::env::temp_dir().join(format!("vela-csv-utf16-{}.csv", std::process::id()));
        std::fs::write(&p, utf16("姓名,分数\n李四,90\n".as_bytes(), false)).unwrap();
        let rows = read_csv(p.to_str().unwrap()).expect("UTF-16 CSV 应能解析");
        assert_eq!(rows[0], vec!["姓名", "分数"]);
        assert_eq!(rows[1], vec!["李四", "90"]);
        let _ = std::fs::remove_file(&p);
    }

    /// RS-02：CSV 与 Excel 同口径——`,,,,` 形态在解析途中就越限返回错误，
    /// 不会先 materialize 出数千万个空 String。
    #[test]
    fn csv_rejects_runaway_cell_count() {
        // 每行 5 个空字段（`,` 分隔 + 行尾换行）：MAX_CELLS/5 行即触顶。
        let text = ",,,,\n".repeat(MAX_CELLS / 5 + 5);
        let err = parse_csv(&text, ',', MAX_CELLS).unwrap_err();
        assert!(err.contains("过大"), "err={err}");
        // 紧贴上限内侧的小表照常解析（边界不误伤）。
        let ok = parse_csv("a,b,c,d,e\n1,2,3,4,5\n", ',', MAX_CELLS).unwrap();
        assert_eq!(ok.len(), 2);
        assert_eq!(ok[1].len(), 5);
    }

    /// RS-01：配额是**累计**的，且在逐格转 String 之前就判定——
    /// 单表超全局上限与多表叠加超限都在这里拦住。
    #[test]
    fn cell_budget_rejects_before_materialize() {
        let mut b = CellBudget::new(MAX_CELLS);
        // 第一张表 10 万格：准入并扣减。
        assert_eq!(b.try_reserve(1_000, 100), Some(100_000));
        assert_eq!(b.remaining(), MAX_CELLS - 100_000);
        // 第二张表 20 万格：准入（累计 30 万）。
        assert_eq!(b.try_reserve(2_000, 100), Some(200_000));
        assert_eq!(b.remaining(), MAX_CELLS - 300_000);
        // 第三张表 30 万格 > 剩余 20 万：拒绝，且不扣减配额。
        assert_eq!(b.try_reserve(3_000, 100), None);
        assert_eq!(b.remaining(), MAX_CELLS - 300_000);
        // 恰好等于剩余配额仍可准入，之后归零。
        assert_eq!(b.try_reserve(2_000, 100), Some(200_000));
        assert_eq!(b.remaining(), 0);
        assert_eq!(b.try_reserve(1, 1), None);

        // 统一口径：单表 > MAX_CELLS 直接拒（旧 MAX_SHEET_CELLS=2_000_000
        // 的单表阈值已删，不会被单表更大的上限放过）。
        let mut single = CellBudget::new(MAX_CELLS);
        assert_eq!(single.try_reserve(MAX_CELLS + 1, 1), None);
        assert_eq!(single.try_reserve(1, MAX_CELLS + 1), None);
        assert_eq!(single.try_reserve(MAX_CELLS, 1), Some(MAX_CELLS));
        // 畸形维度（溢出）按超限处理，不回绕成小值。
        let mut edge = CellBudget::new(MAX_CELLS);
        assert_eq!(edge.try_reserve(usize::MAX, 2), None);
        assert_eq!(edge.remaining(), MAX_CELLS);

        // `admit` 是 read_all_sheets 的准入入口：装不下即 false（跳过该表），
        // 装得下即 true 并扣减；被跳过的大表不占配额，后面的小表仍能进。
        let mut a = CellBudget::new(MAX_CELLS);
        assert!(!a.admit(MAX_CELLS + 1, 1), "超大表必须在展开前被拒");
        assert_eq!(a.remaining(), MAX_CELLS, "被拒的表不消耗配额");
        assert!(a.admit(1_000, 10));
        assert_eq!(a.remaining(), MAX_CELLS - 10_000);

        // 错误文案与常量同源（前端只按「过大」提示）。
        assert!(too_many_cells().contains(&format!("{} 万", MAX_CELLS / 10_000)));
    }

    /// P2-08：预检口径从「工作表 XML 解压后 64MB」改为「估算单元格数 vs
    /// MAX_CELLS」——同样的字节数在旧口径下会放过，新口径按单元格数拒绝。
    #[test]
    fn quota_precheck_uses_estimated_cells_not_raw_xml_bytes() {
        // 恰好等于上限：准入。
        let at_limit = MAX_CELLS as u64 * ESTIMATED_BYTES_PER_CELL;
        assert_eq!(estimated_cells_from_xml_bytes(at_limit), MAX_CELLS);
        assert!(check_estimated_cells(at_limit).is_ok());
        // 再多一个单元格：拒绝（与 MAX_CELLS 同口径，不是另一套字节阈值）。
        assert!(check_estimated_cells(at_limit + ESTIMATED_BYTES_PER_CELL).is_err());
        // 旧阈值 64MB ≈ 335 万单元格，是上限的 6.7 倍——必须被新口径拒绝。
        let old_limit = 64 * 1024 * 1024;
        assert!(estimated_cells_from_xml_bytes(old_limit) > MAX_CELLS);
        assert!(check_estimated_cells(old_limit).is_err());
        // 正常课表体量（< 1MB XML）不受影响。
        assert!(check_estimated_cells(1024 * 1024).is_ok());
    }

    /// P2 解压炸弹修复：`precheck_workbook` 的统计口径与放行边界——
    /// 用 zip crate 造小 zip 验证：xlsx 的工作表 + sharedStrings + styles、
    /// ods 的 content.xml + styles.xml 全部计入；超阈值在打开前拒绝；
    /// 非 zip（.xls / 畸形字节）与空包放行给 calamine 报真实错误。
    #[test]
    fn precheck_counts_all_workbook_parts_and_rejects_bombs() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("vela-xlsx-precheck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        /// 造一个 zip：条目名 → 解压后内容长度（内容用重复字节填充；
        /// deflate 默认压缩，10MB 重复字节落盘只有几 KB）。
        fn build_zip(path: &std::path::Path, entries: &[(&str, usize)]) {
            let mut zw = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
            let opts = zip::write::SimpleFileOptions::default();
            for (name, len) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(&vec![b'a'; *len]).unwrap();
            }
            zw.finish().unwrap();
        }

        // ---- xlsx：三类条目都计入，无关条目（xl/workbook.xml）忽略 ----
        let xlsx = dir.join("normal.xlsx");
        build_zip(
            &xlsx,
            &[
                ("xl/worksheets/sheet1.xml", 1600),
                ("xl/worksheets/sheet2.xml", 200),
                ("xl/sharedStrings.xml", 120),
                ("xl/styles.xml", 80),
                ("xl/workbook.xml", 9999),
            ],
        );
        assert_eq!(
            workbook_xml_uncompressed_bytes(xlsx.to_str().unwrap()),
            Some(2000),
            "工作表 + sharedStrings + styles = 2000，workbook.xml 不计"
        );
        assert_eq!(estimated_cells_from_xml_bytes(2000), 100);
        assert!(precheck_workbook(xlsx.to_str().unwrap()).is_ok());

        // ---- 超阈值：估算单元格数 > MAX_CELLS 必须在打开前拒绝 ----
        let bomb = dir.join("bomb.xlsx");
        let over =
            MAX_CELLS * ESTIMATED_BYTES_PER_CELL as usize + ESTIMATED_BYTES_PER_CELL as usize;
        build_zip(&bomb, &[("xl/worksheets/sheet1.xml", over)]);
        let err = precheck_workbook(bomb.to_str().unwrap()).unwrap_err();
        assert!(err.contains("过大"), "err={err}");
        // 恶意包把膨胀体积全塞进 sharedStrings/styles 同样被拦（旧口径只看工作表）。
        let side_bomb = dir.join("bomb-styles.xlsx");
        build_zip(
            &side_bomb,
            &[("xl/worksheets/sheet1.xml", 200), ("xl/styles.xml", over)],
        );
        assert!(precheck_workbook(side_bomb.to_str().unwrap()).is_err());

        // ---- ods：content.xml + styles.xml 计入 ----
        let ods = dir.join("doc.ods");
        build_zip(
            &ods,
            &[
                ("content.xml", 1200),
                ("styles.xml", 800),
                ("META-INF/manifest.xml", 500),
            ],
        );
        assert_eq!(
            workbook_xml_uncompressed_bytes(ods.to_str().unwrap()),
            Some(2000)
        );
        assert!(precheck_workbook(ods.to_str().unwrap()).is_ok());

        // ---- 非 zip 放行：.xls（OLE2 魔数）/ 畸形字节不得被预检误伤 ----
        let xls = dir.join("legacy.xls");
        std::fs::write(&xls, b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1 not a zip").unwrap();
        assert_eq!(workbook_xml_uncompressed_bytes(xls.to_str().unwrap()), None);
        assert!(precheck_workbook(xls.to_str().unwrap()).is_ok());
        let csv = dir.join("plain.csv");
        std::fs::write(&csv, b"a,b\n1,2\n").unwrap();
        assert!(precheck_workbook(csv.to_str().unwrap()).is_ok());

        // ---- zip 但没有任何被统计条目：无估算依据，放行 ----
        let odd = dir.join("odd.xlsx");
        build_zip(&odd, &[("xl/workbook.xml", 4096)]);
        assert_eq!(workbook_xml_uncompressed_bytes(odd.to_str().unwrap()), None);
        assert!(precheck_workbook(odd.to_str().unwrap()).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// P2-08：任何工作表因配额被跳过都必须把表名带回前端可见的错误里——
    /// 不再静默返回另一张「能读但不是课表」的小表。
    #[test]
    fn skipped_sheet_names_are_surfaced_instead_of_importing_wrong_sheet() {
        let real = vec![vec!["周一".to_string(), "高数".to_string()]];
        // 有小表可读 + 有表被跳过：整次导入中止，表名在错误里。
        let err = finalize_sheets(vec![real.clone()], vec!["垃圾大表".into()]).unwrap_err();
        assert!(err.contains("垃圾大表"), "err={err}");
        assert!(err.contains("已中止导入"), "err={err}");
        // 全部被跳过：同样是「过大」语义 + 表名。
        let err = finalize_sheets(Vec::new(), vec!["Sheet1".into(), "Sheet2".into()]).unwrap_err();
        assert!(
            err.contains("Sheet1") && err.contains("Sheet2"),
            "err={err}"
        );
        // 没有表被跳过：保持「非空单元格最多」的旧选择逻辑。
        let empty = vec![vec![String::new()]];
        let picked = finalize_sheets(vec![empty, real.clone()], Vec::new()).unwrap();
        assert_eq!(picked, real);
        // 没有表被跳过但也无可读内容：仍是「没有可读取的课表」。
        assert!(finalize_sheets(vec![vec![vec![String::new()]]], Vec::new()).is_err());
    }

    #[test]
    fn cell_to_string_normalizes_integral_floats() {
        assert_eq!(cell_to_string(&Data::Float(2.0)), "2");
        assert_eq!(cell_to_string(&Data::Float(2.5)), "2.5");
        assert_eq!(cell_to_string(&Data::Empty), "");
    }
}
