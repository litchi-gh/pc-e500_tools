// パネルに描くケースの選び方。PC-E500 エミュレータの PocketLayout.LookOfRom と同じ決め方で、
// ROM の大きさと機種の番号で機種の系統を絞り、ファイルの名前かバージョンで、その中のどれかを決める。
import * as path from "node:path";
import { MachineInfo } from "./client";

/** 知っている ROM のバージョンと機種。整数部が改訂の番号、小数部が機種の番号（docs/analysis/27_ROM_VERSIONS_MODELS.md）。 */
const KNOWN_ROMS: ReadonlyArray<readonly [string, string]> = [
  ["2.1", "PC-1480U"],
  ["2.2", "PC-E500"],
  ["3.2", "PC-E500"],
  ["7.2", "PC-E500"],
  ["6.2", "PC-E500BL(PJ)"],
  ["5.3", "PC-E500"],
  ["6.3", "PC-E500"],
  ["7.3", "PC-E500"],
  ["8.3", "PC-E500S"],
  ["6.4", "PC-1490UII"],
  ["8.4", "PC-U6000"],
  ["7.5", "PC-E550"],
  ["8.5", "PC-E650"],
];

/**
 * ROM のファイルの名前での、機種の書き方を返す。
 * @param model 機種の名前。
 * @returns 「PC-」を除いた名前。PC-E500BL(PJ) は E500BL と E500PJ の 2 通り。
 */
export function fileNamesOf(model: string): string[] {
  return model === "PC-E500BL(PJ)" ? ["E500BL", "E500PJ"] : [model.startsWith("PC-") ? model.slice(3) : model];
}

/**
 * ファイルの名前が、その機種のものかを調べる。
 * @param fileName ファイルの名前（拡張子を除く）。
 * @param written 機種の書き方（fileNamesOf の値）。
 * @returns 名前に含まれていれば true。すぐ後ろに文字か数字が続くものは別の機種とする（E500 は E500S に当たらない）。
 */
export function names(fileName: string, written: string): boolean {
  const at = fileName.toUpperCase().indexOf(written.toUpperCase());
  return at >= 0 && (at + written.length === fileName.length || !/[\p{L}\p{N}]/u.test(fileName[at + written.length]));
}

/**
 * ROM の大きさと機種の番号から、考えられる機種を返す。
 * @param romKB ROM の大きさ（KB）。
 * @param code 機種の番号（バージョンの小数部）。
 * @returns 機種の名前。ほかに手がかりがなければ先頭のものにする。
 */
function familyOf(romKB: number, code: number): string[] {
  if (romKB === 384) {
    switch (code) {
      case 3:
        return ["PC-E500S"];
      case 4:
        return ["PC-U6000"];
      default:
        return ["PC-E650"];
    }
  }
  switch (code) {
    case 1:
      return ["PC-1480U"];
    case 2:
      return ["PC-E500", "PC-E500BL(PJ)"];
    case 4:
      // ファイルの名前が PC-1490U でなければ、PC-1490UII とみなす（PC-1490U の ROM は手元にない）。
      return ["PC-1490UII", "PC-1490U"];
    case 5:
      return ["PC-E550"];
    default:
      return ["PC-E500"];
  }
}

/**
 * ROM に合うケースを決める。系統の中から、ファイルの名前、バージョンの順に手がかりを探す。
 * @param fileName ROM のファイルの名前（拡張子を除く）。
 * @param romKB ROM の大きさ（KB）。
 * @param code 機種の番号（バージョンの小数部）。
 * @param version ROM のバージョン（"7.2" の形）。
 * @returns 機種の名前。
 */
export function lookOfRom(fileName: string, romKB: number, code: number, version: string): string {
  const family = familyOf(romKB, code);
  for (const model of family) {
    if (fileNamesOf(model).some(written => names(fileName, written))) return model;
  }
  for (const [knownVersion, model] of KNOWN_ROMS) {
    if (knownVersion === version && family.includes(model)) return model;
  }
  return family[0];
}

/**
 * 開いている本体のケースを決める。
 * @param info 本体の情報。開いていなければ undefined。
 * @param romFile ROM のファイル。分からなければ、大きさとバージョンだけで決める。
 * @returns 機種の名前。本体を開いていなければ PC-E500。
 */
export function appearance(info: MachineInfo | undefined, romFile?: string): string {
  if (!info) return "PC-E500";
  const code = Number(info.romVersion.split(".")[1]);
  const name = romFile ? path.basename(romFile, path.extname(romFile)) : "";
  // バージョンを読み取れない ROM（"?"）では、code が数にならない。
  return lookOfRom(name, info.romKB, Number.isFinite(code) ? code : 0, info.romVersion);
}
