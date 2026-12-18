// この拡張の古い名前（Pocket BASIC / ASM Linter）のときの設定を、いまの名前に引き継ぐ。
import * as vscode from "vscode";

/** 古い設定の名前と、いまの名前。 */
const OLD: Readonly<Record<string, string>> = {
  "pocketBasic.requireLineNumbers": "pcE500.basic.requireLineNumbers",
  "pocketBasic.checkMissingTargets": "pcE500.basic.checkMissingTargets",
  "pocketAsm.includeDirectories": "pcE500.asm.includeDirectories",
  "pocketAsm.defines": "pcE500.asm.defines",
  "pocketAsm.assemblerPath": "pcE500.asm.assemblerPath",
  ...Object.fromEntries(
    ["emulatorPath", "diskFolder", "corePath", "romPath", "ramKB", "speed", "openPanelOnDebug", "serverPath"].map(k => [
      `pocketE500.${k}`,
      `pcE500.${k}`,
    ]),
  ),
};
/** 引き継ぎが済んだことを覚えておくキー。 */
const DONE = "settingsTakenOver";

/**
 * 古い名前の設定を、いまの名前に写す。いまの名前にすでに値があれば触らない。
 * ユーザー設定で 1 回、ワークスペースごとに 1 回だけ行う。
 * @param context 拡張のコンテキスト。済んだことを globalState と workspaceState に覚える。
 */
export async function migrateSettings(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  const levels = [
    { state: context.globalState, target: vscode.ConfigurationTarget.Global, key: "globalValue" as const, on: true },
    {
      state: context.workspaceState,
      target: vscode.ConfigurationTarget.Workspace,
      key: "workspaceValue" as const,
      // 信頼していないフォルダでは設定が見えないので、信頼されたときにもう一度呼ばれるのを待つ。
      on: vscode.workspace.workspaceFolders !== undefined && vscode.workspace.isTrusted,
    },
  ];
  for (const { state, target, key, on: enabled } of levels) {
    if (!enabled || state.get<boolean>(DONE)) continue;
    let failed = false;
    for (const [from, to] of Object.entries(OLD)) {
      const value = config.inspect(from)?.[key];
      if (value === undefined || config.inspect(to)?.[key] !== undefined) continue;
      // 書けない設定があれば、済んだことにせず、次の起動でやり直す。
      try {
        await config.update(to, value, target);
      } catch {
        failed = true;
      }
    }
    if (!failed) await state.update(DONE, true);
  }
}
