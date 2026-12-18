// @ts-check
// 「環境を確認」のページ（src/setup/panel.ts が開く）。確かめた結果と、直すためのボタンを並べる。
(function () {
  /** 拡張とやり取りするための VS Code の API。 */
  // @ts-ignore acquireVsCodeApi は VS Code が用意する
  const vscode = acquireVsCodeApi();
  /** ページの言葉が英語か（拡張が <html lang> に入れる）。 */
  const EN = document.documentElement.lang === "en";

  /**
   * 表示の言葉に合わせて文字を選ぶ。
   * @param {string} ja 日本語の文字。
   * @param {string} en 英語の文字。
   * @returns {string} 表示する文字。
   */
  const L = (ja, en) => (EN ? en : ja);

  /**
   * id で要素を探す。ページに必ずあるものだけに使う（なくても調べない）。
   * @param {string} id 要素の id。
   * @returns {HTMLElement} 見つけた要素。
   */
  const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
  /** 結果の状態ごとの印。 */
  const MARK = /** @type {Record<string, string>} */ ({ ok: "✓", error: "✕", info: "–" });
  /** 結果の状態ごとの言葉。印の形だけに頼らないように、文字でも出す。 */
  const SAID = /** @type {Record<string, string>} */ ({
    ok: L("使えます", "OK"),
    error: L("要対応", "To fix"),
    info: L("任意", "Optional"),
  });

  /**
   * 要素を作る。
   * @param {string} tag 要素の種類。
   * @param {string} className クラス（空なら付けない）。
   * @param {string} [text] 中の文字。
   * @returns {HTMLElement} 作った要素。
   */
  const element = (tag, className, text = "") => {
    const created = document.createElement(tag);
    if (className) created.className = className;
    created.textContent = text;
    return created;
  };

  $("check").addEventListener("click", () => vscode.postMessage({ type: "check" }));
  $("settings").addEventListener("click", () => vscode.postMessage({ type: "settings" }));
  window.addEventListener("message", event => {
    const message = event.data;
    document.body.classList.toggle("busy", message.type === "busy");
    /** @type {HTMLButtonElement} */ ($("check")).disabled = message.type === "busy";
    if (message.type === "busy") {
      $("summary").textContent = L("確認中…", "Checking…");
      return;
    }
    if (message.type !== "checks") return;
    $("summary").textContent = message.summary.text;
    $("summary").className = message.summary.state;
    for (const group of ["assembler", "emulator"]) {
      const checks = message.checks.filter((/** @type {any} */ check) => check.group === group);
      $(group).replaceChildren(...checks.map(rowOf));
    }
  });

  /**
   * 確かめた結果 1 つの行を作る：印、見出しと説明、直すためのボタン。
   * @param {any} check 結果（id、state、title、lines、fixes）。
   * @returns {HTMLElement} 行の要素。
   */
  function rowOf(check) {
    const row = element("div", `row ${check.state}`);
    const mark = element("span", "mark", MARK[check.state]);
    // 読み上げには、印ではなく見出しの横の言葉を使う。
    mark.setAttribute("aria-hidden", "true");
    const text = element("div", "text");
    const title = element("div", "title", check.title);
    title.append(element("span", "said", SAID[check.state]));
    text.append(title);
    for (const line of check.lines) text.append(element("div", "line", line));

    const buttons = element("span", "buttons");
    check.fixes.forEach((/** @type {any} */ fix, /** @type {number} */ index) => {
      const button = element("button", fix.kind === "use" ? "main" : "", fix.label);
      if (fix.value) button.title = fix.value;
      button.addEventListener("click", () => vscode.postMessage({ type: "fix", id: check.id, index }));
      buttons.append(button);
    });
    row.append(mark, text, buttons);
    return row;
  }

  vscode.postMessage({ type: "ready" });
})();
