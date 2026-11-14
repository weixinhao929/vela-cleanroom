/**
 * 图库本地导入的共用前半段：选文件 → 复制进 app data/gallery → 转 asset 地址。
 *
 * 两处调用方（设置页「图片管理」/ 图库小组件）的**写回管线与标签兜底各自不同**
 * （设置页按 URL 去重、标签回退文件名、经 commit 整表写回；组件按输入标签兜底、
 * 经 appendPhotos 函数式追加），故只共用这段纯文件通道；去重、标签来源与错误
 * 处理留在调用方（设置页静默忽略取消/失败，组件打印一条日志）。
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import { importGalleryFile } from "../gallery-api";
import { pickFilePath } from "../file-dialog";

/** 图库可选图片格式（设置页与图库小组件共用同一过滤器）。 */
const GALLERY_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];

interface PickedGalleryFile {
  /** 选中文件的源绝对路径（调用方用作标签兜底来源）。 */
  pickedPath: string;
  /** 复制进图库目录后的磁盘路径。 */
  path: string;
  /** 原图的 asset 协议地址。 */
  url: string;
  /** 缩略图 asset 地址；原图够小或格式无法解码时为 undefined。 */
  thumbUrl?: string;
}

/**
 * 选一张图片并导入图库目录。
 *
 * @param tr - 翻译函数（选择对话框标题与过滤器名）。
 * @returns 导入结果；用户取消返回 null。导入失败按原样抛出，由调用方处理。
 */
export async function pickAndImportGalleryFile(tr: (key: string) => string): Promise<PickedGalleryFile | null> {
  const picked = await pickFilePath({
    title: tr("选择图片"),
    filters: [{ name: tr("图片"), extensions: GALLERY_IMAGE_EXTENSIONS }]
  });
  if (!picked) return null;
  const res = await importGalleryFile(picked);
  return {
    pickedPath: picked,
    path: res.path,
    url: convertFileSrc(res.path),
    thumbUrl: res.thumb ? convertFileSrc(res.thumb) : undefined
  };
}
