/**
 * Chinese display layer — workout-sync settings.
 *
 * Keys are the exact English source strings; values are Simplified Chinese.
 * An entry that is missing falls back to English, so this table is safe to
 * extend in slices. Server- and daemon-provided error text stays as produced;
 * only interface copy is listed here.
 */
export const messages: Record<string, string> = {
  /* ── workout sync (WorkoutSyncSettings) ─────────────────────── */
  "Workout sync": "训练同步",
  "Sign in to sync this account's workouts.": "登录后即可同步此账号的训练。",
  "Sync could not be confirmed.": "无法确认同步。",
  "Sync is manual. It shares this account's workout history with the selected service. Guest workouts stay on this device unless you explicitly import them.":
    "同步为手动操作。它会将此账号的训练历史共享给所选服务。除非你明确导入，访客训练会保留在本机。",
  "MCP and pi do not automatically follow your desktop account. By default they continue using the guest store; already running processes keep the store they opened. Explicit store or principal settings select a separate store.":
    "MCP 与 pi 不会自动跟随你的桌面账号。默认情况下它们继续使用访客存储；已在运行的进程会保留其打开时的存储。显式指定存储或主体设置会选择独立的存储。",
  "Connect sync": "连接同步",
  "Destination": "目标位置",
  "Preview guest import": "预览访客导入",
  "To copy": "待复制",
  "already present": "已存在",
  "conflicts kept unchanged": "冲突保持未变",
  "Import keeps the guest originals and allows this account's workouts to be uploaded to the destination below when you manually sync.":
    "导入会保留访客原始记录，并允许你在手动同步时将此账号的训练上传到下方目标位置。",
  "Guest import finished. Copied {copied}; conflicts {conflicts}.":
    "访客导入完成。已复制 {copied} 条；冲突 {conflicts} 条。",
  "Import guest workouts and allow sync": "导入访客训练并允许同步",
  "Sync is enabled for this account and destination.": "此账号与目标位置的同步已启用。",
  "Sync is not enabled.": "同步未启用。",
  "Pending workouts": "待处理训练",
  "Sync finished. Pulled {pulled}, uploaded {pushed}, conflicts {conflicts}.":
    "同步完成。拉取 {pulled} 条，上传 {pushed} 条，冲突 {conflicts} 条。",
  "Sync did not finish. An upload may already have reached the service; retry to reconcile.":
    "同步未完成。上传可能已经到达服务端；请重试以核对。",
  "Stop syncing": "停止同步",
  "Allow sync for this account": "允许此账号同步",
};
