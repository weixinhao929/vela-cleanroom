import { SectionTitle } from "../shared";
import type { CSSProperties } from "react";
import { useT } from "../../../i18n-lite";
import { useFxEffectEnabled } from "../../../lib/fx";
import { ParticleText } from "../../../lib/rb";

// 收款码图片属个人资产：公开仓库导出会剔除它们。
// 用 glob 式按需取图，图片缺失时下方捐款卡片区块整体不渲染，构建不报缺文件。
const donateImages = import.meta.glob<{ default: string }>("../../../assets/donate-*.jpg", {
  eager: true
});
const donateWechat = donateImages["../../../assets/donate-wechat.jpg"]?.default;
const donateAlipay = donateImages["../../../assets/donate-alipay.jpg"]?.default;

declare const __APP_VERSION__: string;
const APP_VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.1.0";

export function LicensePage() {
  const tr = useT();
  // 粒子文字（含旧版环形文字装饰）受「特效管理」particleText 开关控制；
  // 关闭时不挂 canvas，省掉 rAF 粒子循环。
  const particleFx = useFxEffectEnabled("particleText");
  return (
    <section className="tm-section">
      <SectionTitle id="license.license" text={tr("许可证")} />
      {/**/}
      {particleFx && <ParticleText text="Vela" className="tm-license-particles" height={150} />}
      <div className="tm-license-item" style={{ "--sti": 0 } as CSSProperties}>
        <span>{tr("版本")}</span>
        <b>{APP_VERSION}</b>
      </div>
      <div className="tm-license-item" style={{ "--sti": 1 } as CSSProperties}>
        <span>{tr("作者")}</span>
        <b>浩浩浩</b>
      </div>
      <div className="tm-license-item" style={{ "--sti": 2 } as CSSProperties}>
        <span>{tr("许可证")}</span>
        <b>{tr("MIT 开源许可")}</b>
      </div>
      <div className="tm-license-item" style={{ "--sti": 3 } as CSSProperties}>
        <span>{tr("构建")}</span>
        <b>{tr("社区版")}</b>
      </div>
      <div className="tm-note">
        {tr("本应用为本地桌面小组件应用，用于学习和个人使用。所有小组件与数据均保存在本地。")}
      </div>
      {(donateWechat || donateAlipay) && (
        <>
          <SectionTitle style={{ marginTop: 22 }} text={tr("请作者喝杯奶茶")} />
          <p className="tm-donate-note">{tr("如果这款小组件陪你度过了高效的时光，可以请作者喝杯奶茶～")}</p>
          <div className="tm-donate-cards">
            {donateWechat && (
              <figure className="tm-donate-card">
                <img src={donateWechat} alt={tr("微信收款码")} loading="lazy" />
                <figcaption>{tr("微信")}</figcaption>
              </figure>
            )}
            {donateAlipay && (
              <figure className="tm-donate-card">
                <img src={donateAlipay} alt={tr("支付宝收款码")} loading="lazy" />
                <figcaption>{tr("支付宝")}</figcaption>
              </figure>
            )}
          </div>
        </>
      )}
    </section>
  );
}
