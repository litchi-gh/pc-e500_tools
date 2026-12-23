// ROM ごとに描くケースの機種を確かめる。選び方はエミュレータの PocketLayout.LookOfRom と同じ。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appearance, lookOfRom } from "../emu/appearance";

// ROM から機種を選ぶ順番と、ファイル名の扱い
describe("appearance", () => {
  it("follows the file name when it fits the ROM, else the version, else the model code", () => {
    // [ファイル名, ROM の KB, 機種の番号, ROM のバージョン, 期待する機種]
    const cases: [string, number, number, string, string][] = [
      ["PC-E500PJ(6.2)", 256, 2, "6.2", "PC-E500BL(PJ)"],
      ["PC-E500BL", 256, 2, "6.2", "PC-E500BL(PJ)"],
      ["rom", 256, 2, "6.2", "PC-E500BL(PJ)"],
      ["rom", 256, 2, "7.2", "PC-E500"],
      ["PC-E500(6.2)", 256, 2, "6.2", "PC-E500"],
      ["rom", 256, 3, "7.3", "PC-E500"],
      ["PC-E500S", 256, 5, "7.5", "PC-E550"],
      ["rom", 256, 1, "2.1", "PC-1480U"],
      ["rom", 256, 4, "6.4", "PC-1490UII"],
      ["PC-1490U", 256, 4, "6.4", "PC-1490U"],
      ["PC-1490UII(6.4)", 256, 4, "6.4", "PC-1490UII"],
      ["rom", 256, 9, "9.9", "PC-E500"],
      ["rom", 384, 3, "8.3", "PC-E500S"],
      ["PC-E650", 384, 4, "8.4", "PC-U6000"],
      ["rom", 384, 5, "8.5", "PC-E650"],
      ["rom", 384, 9, "9.9", "PC-E650"],
    ];
    for (const [file, romKB, code, version, want] of cases) {
      assert.equal(lookOfRom(file, romKB, code, version), want, `${file} (${version})`);
    }
  });

  it("takes the ROM file's name without its folder and extension", () => {
    // appearance が見るのは、この 2 つだけ
    const info = { romKB: 256, romVersion: "6.2" } as Parameters<typeof appearance>[0];
    assert.equal(appearance(info, "/roms/PC-E500.bin"), "PC-E500");
    assert.equal(appearance(info, "/roms/rom.bin"), "PC-E500BL(PJ)");
    assert.equal(appearance(undefined), "PC-E500");
  });
});
