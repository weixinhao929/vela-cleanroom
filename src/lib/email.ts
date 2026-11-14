/**
 * 邮件域 API（P2-7）：账户读写、连接测试、拉信、已读/删除回写。
 *
 * 类型单一来源：Rust `email.rs` 的 ts-rs 绑定（EmailAccount / EmailMessage）。
 * 只封装 IPC；组件保留自己的加载态、错误提示与乐观更新。
 */
import { invoke, isTauri } from "./tauri";
import type { EmailAccount } from "../types/bindings/EmailAccount";
import type { EmailMessage } from "../types/bindings/EmailMessage";

export type { EmailAccount, EmailMessage };

export function loadEmailAccounts(): Promise<EmailAccount[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<EmailAccount[]>("load_email_accounts");
}

export function saveEmailAccounts(accounts: EmailAccount[]): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("save_email_accounts", { accounts });
}

export function testEmailAccount(account: EmailAccount): Promise<string> {
  if (!isTauri()) return Promise.reject(new Error("邮件连接测试需要桌面版"));
  return invoke<string>("test_email_account", { account });
}

export function fetchEmails(account: EmailAccount, limit?: number): Promise<EmailMessage[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<EmailMessage[]>("fetch_emails", { account, limit });
}

export function markEmailSeen(account: EmailAccount, uid: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("mark_email_seen", { account, uid });
}

export function deleteEmail(account: EmailAccount, uid: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("delete_email", { account, uid });
}
