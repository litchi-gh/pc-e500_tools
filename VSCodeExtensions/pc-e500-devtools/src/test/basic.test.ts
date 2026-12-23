// BASIC のデータの読み書き（src/emu/basic.ts）を、本体なしで確かめる。形は 15_BASIC_INTERNALS.md のとおり。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  driveName,
  encodeNumber,
  encodeSource,
  encodeString,
  encodeValue,
  findVariable,
  formatNumber,
  isShown,
  parseProgram,
  parseVariables,
  sourceLineNumbers,
  usedLetters,
} from "../emu/basic";

/**
 * 16 進の並びをバイト列にする。
 * @param hex 空白で区切った 16 進。
 * @returns バイト列。
 */
const bytes = (hex: string): Uint8Array =>
  Uint8Array.from(
    hex
      .trim()
      .split(/\s+/)
      .map(h => parseInt(h, 16)),
  );

/**
 * 変数が入る DATA ブロックを作る。
 * ブロックのヘッダー 22h バイト、FF 00 01 00、10 個の区画の位置（3 バイトずつ）、区画の中身の順。
 * @param sections 区画の番号（0〜9）と中身（16 進）。ない区画は空になる。
 * @returns ブロックのバイト列。
 */
function dataBlock(sections: Record<number, string>): Uint8Array {
  const head = 0x22 + 4 + 30 + 8;
  const parts: Uint8Array[] = [];
  const positions: number[] = [];
  let pos = head;
  for (let i = 0; i < 10; i++) {
    positions.push(pos);
    if (i === 2 || i === 7) continue; // 次の区画と同じ位置になる（あとで入れる）
    const part = sections[i] ? bytes(sections[i]) : new Uint8Array(0);
    parts.push(part);
    pos += part.length;
  }
  positions[2] = positions[3];
  positions[7] = positions[8];
  const block = new Uint8Array(pos);
  block.set([0xff, 0, 1, 0], 0x22);
  positions.forEach((p, i) => block.set([p & 255, (p >> 8) & 255, p >> 16], 0x26 + i * 3));
  let next = head;
  for (const part of parts) {
    block.set(part, next);
    next += part.length;
  }
  return block;
}

// メモリの中のプログラムと変数、打ち込む値、LOAD 用のテキスト
describe("BASIC in RAM", () => {
  it("formats numbers as BASIC keeps them (15_BASIC_INTERNALS.md §15.1.1)", () => {
    assert.equal(formatNumber(bytes("00 00 15 00 00 00 00")), "1.5");
    assert.equal(formatNumber(bytes("08 02 12 34 56 00 00")), "-123.456");
    assert.equal(formatNumber(bytes("00 63 10 00 00 00 00")), "1E+99");
    assert.equal(formatNumber(bytes("08 9D 10 00 00 00 00")), "-1E-99");
    assert.equal(formatNumber(bytes("00 00 00 00 00 00 00")), "0");
    assert.equal(formatNumber(bytes("00 09 12 34 56 78 90")), "1234567890");
    assert.equal(formatNumber(bytes("00 FF 33 33 33 33 33")), "0.3333333333");
    assert.equal(formatNumber(bytes("01 FF 33 33 33 33 33 33 33 33 33 33")), "0.33333333333333333333");
  });

  it("reads the lines of a program block", () => {
    // 10 PRINT "HI" / 20 END（15_BASIC_INTERNALS.md §15.3 の例）。前に 22h バイトのブロックのヘッダーが付く
    const file = bytes(
      "FF 00 00 00 34 00 00 45 00 00 00 00 00 00 00 00 00 00 0D 00 0A 07 FE 60 22 48 49 22 0D 00 14 03 FE 5A 0D FF",
    );
    const block = new Uint8Array(0x22 + file.length);
    block.set(file, 0x22);
    const lines = parseProgram(block, 0xbf000);
    assert.deepEqual(
      lines.map(l => [l.number, l.address, l.first]),
      [
        [10, 0xbf035, 0xbf038],
        [20, 0xbf03f, 0xbf042],
      ],
    );
  });

  it("reads variables, strings and arrays (as dumped from the emulator)", () => {
    const block = dataBlock({
      // DIM P(2): P(1)=7、DIM S(1,2): S(0,1)=1、S(1,0)=2、S(1,2)=3
      0:
        "01 1D 00 00 50 01 02 00 00 00 00 00 00 00 00 00 00 70 00 00 00 00 00 00 00 00 00 00 00" +
        " 01 34 00 00 53 02 01 00 02 00" +
        " 00 00 00 00 00 00 00 00 00 10 00 00 00 00 00 00 00 00 00 00 00 00 00 20 00 00 00 00 00 00 00 00 00 00 00 00 00 30 00 00 00 00",
      // DIM R$(1): R$(1)="Q"（文字の区画の 0 から。R$(1) は 0 の位置の 1 文字）
      3: "01 11 00 00 52 01 01 00 00 00 00 00 00 00 00 00 01",
      // A=1.5、C=-2
      4: "01 0C 00 00 41 00 00 15 00 00 00 00 01 0C 00 00 43 08 00 20 00 00 00 00",
      // XY=3
      5: "02 0D 00 00 58 59 00 00 30 00 00 00 00",
      // D#=0.33333…（倍精度）
      6: "01 11 00 00 44 01 FF 33 33 33 33 33 00 00 00 00 00",
      // B$="HI" は文字の区画の 1 から、Z$="Z" は 3 から
      8: "01 09 00 00 42 01 00 00 02 01 09 00 00 5A 03 00 00 01",
      9: "51 48 49 5A",
    });

    const vars = parseVariables(block);
    const byName = new Map(vars.map(v => [v.name, v]));
    assert.equal(byName.get("A")?.value, "1.5");
    assert.equal(byName.get("A")?.fixed, true);
    assert.equal(byName.get("C")?.value, "-2");
    assert.equal(byName.get("XY")?.value, "3");
    assert.equal(byName.get("D#")?.value, "0.3333333333");
    assert.equal(byName.get("B$")?.value, '"HI"');
    assert.equal(byName.get("Z$")?.value, '"Z"');

    // 配列は、要素ごとの値になる
    assert.deepEqual(
      byName.get("P()")?.elements?.map(e => e.value),
      ["0", "7", "0"],
    );
    assert.deepEqual(
      byName.get("S()")?.elements?.map(e => `${e.index}=${e.value}`),
      ["(0,0)=0", "(0,1)=1", "(0,2)=0", "(1,0)=2", "(1,1)=0", "(1,2)=3"],
    );
    assert.deepEqual(
      byName.get("R$()")?.elements?.map(e => e.value),
      ['""', '"Q"'],
    );
  });

  it("finds the letters a program uses as variables (lines as ROM 7.2 stored them)", () => {
    const tokens = [
      "FE 59 1E 05 51 20 57 0D", // REM Q W
      "53 3D 1D 00 00 10 00 00 00 00 3A 3A 27 1E 06 20 56 20 55 0D", // S=1:' V U
      "FE 60 22 58 20 59 22 3B 4C 3A 42 24 3D 22 5A 22 0D", // PRINT "X Y";L:B$="Z"
      "FE 5E 4B 2C 22 4A 22 2C 35 0D", // DATA K,"J",5
      // *MAIN:AB=&HEF+N#+P(1)+1.5#
      "2A 4D 41 49 4E 3A 41 42 3D 26 48 45 46 2B 4E 23 2B 50 28 1D 00 00 10 00 00 00 00 29 2B 1D 01 00 15 00 00 00 00 00 00 00 00 00 0D",
      "FE 2B 2A 1C 00 00 4D 41 49 4E 0D", // GOTO *MAIN
      "FE 5E 4B 3A 44 3D 45 0D", // DATA K:D=E
    ].map(bytes);
    const file = [...bytes("FF 00 00 00 34 00 00 00 00 00 00 00 00 00 00 00 00 00 0D")];
    tokens.forEach((t, i) => file.push(0, (i + 1) * 10, t.length, ...t));
    file.push(0xff);
    const block = new Uint8Array(0x22 + file.length);
    block.set(file, 0x22);
    const letters = usedLetters(block);
    assert.deepEqual([...letters].sort(), ["D", "E", "L", "S"]);

    // 一覧に出すもの: プログラムが使う 1 文字の変数（0 でも）、0 でない変数、そのほかの名前の変数
    assert.ok(isShown({ name: "L", kind: "number", fixed: true, value: "0" }, letters));
    assert.ok(isShown({ name: "Q", kind: "number", fixed: true, value: "5" }, letters));
    assert.ok(!isShown({ name: "Q", kind: "number", fixed: true, value: "0" }, letters));
    assert.ok(isShown({ name: "AB", kind: "number", value: "0" }, letters));
  });

  it("encodes numbers and strings as BASIC keeps them", () => {
    /**
     * バイト列を、空白で区切った 16 進にする。
     * @param b バイト列。
     * @returns 1 バイト 2 桁の文字列。
     */
    const hex = (b: Uint8Array): string => [...b].map(x => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    // 15_BASIC_INTERNALS.md §15.1.1 の値と、エミュレータで見た 0 の形
    for (const [typed, want] of [
      ["1.5", "00 00 15 00 00 00 00"],
      ["-123.456", "08 02 12 34 56 00 00"],
      ["1E99", "00 63 10 00 00 00 00"],
      ["-1E-99", "08 9D 10 00 00 00 00"],
      ["0", "00 00 00 00 00 00 00"],
      ["-0.0", "00 00 00 00 00 00 00"],
      ["1234567890", "00 09 12 34 56 78 90"],
      [".3333333333", "00 FF 33 33 33 33 33"],
      ["&HFF", "00 02 25 50 00 00 00"],
      ["99999999995", "00 0B 10 00 00 00 00"],
      ["007", "00 00 70 00 00 00 00"],
    ]) {
      assert.equal(hex(encodeNumber(typed, false)), want, typed);
    }

    // 倍精度（12 バイト）
    assert.equal(hex(encodeNumber("1.5#", true)), "01 00 15 00 00 00 00 00 00 00 00 00");
    assert.equal(hex(encodeNumber("-2", true)), "09 00 20 00 00 00 00 00 00 00 00 00");
    assert.equal(hex(encodeNumber("0", true)), "01 00 00 00 00 00 00 00 00 00 00 00");

    // 数でないもの、指数が 2 桁を超えるものは断る
    for (const bad of ["", ".", "abc", "1E100", "1E-100", "1 2", "--1"]) {
      assert.throws(() => encodeNumber(bad, false), Error, bad);
    }

    // 一覧に出た形は、そのまま打ち直せる
    for (const shown of ["1E+99", "-1E-99", "0.3333333333", "-123.456"]) {
      assert.equal(formatNumber(encodeNumber(shown, false)), shown);
    }

    // 文字列。引用符は外し、カナと ¥ は本体の文字コードにする
    assert.equal(hex(encodeString('"HI"')), "48 49");
    assert.equal(hex(encodeString("ｱ¥ ")), "B1 5C 20");
    assert.equal(hex(encodeString('"\\\\x0dA"')), "0D 41");
    assert.throws(() => encodeString("漢"));
    assert.throws(() => encodeValue({ offset: 0, length: 2, type: "string" }, "ABC"), /今は 2 文字、入力は 3 文字/);

    // 変数は、大文字小文字と空白の違いを無視して探せる
    const vars = parseVariables(
      dataBlock({
        3: "01 11 00 00 52 01 01 00 00 00 00 00 00 00 00 00 01",
        4: "01 0C 00 00 41 00 00 15 00 00 00 00",
        9: "5C",
      }),
    );
    assert.equal(findVariable(vars, "a")?.place?.length, 7);
    assert.equal(findVariable(vars, "r$( 1 )")?.value, '"¥"');
    assert.equal(findVariable(vars, "R$(2)"), undefined);
  });

  it("prepares source text for LOAD", () => {
    const { bytes: b, unsupported } = encodeSource('﻿10 PRINT "ｱｲ¥"\n20 END\n\n');
    assert.equal(Buffer.from(b).toString("latin1"), '10 PRINT "\xb1\xb2\x5c"\r\n20 END\r\n');
    assert.equal(unsupported, "");

    // 本体にない文字と、行番号のない行は知らせる
    assert.equal(encodeSource('10 PRINT "漢"').unsupported, "漢");
    const gaps = encodeSource("10 A=1\n\nREM no number\n20 B=2\n");
    assert.equal(Buffer.from(gaps.bytes).toString("latin1"), "10 A=1\r\n20 B=2\r\n");
    assert.equal(gaps.skipped, 1);

    // 行番号の拾い出しと、ドライブに置くときの名前（8 文字 + BAS）
    assert.deepEqual(sourceLineNumbers("10 A=1\r\n  20 B=2\r\nREM\n"), [10, 20, undefined, undefined]);
    assert.equal(driveName("star run.bas"), "STARRUN.BAS");
    assert.equal(driveName("日本.bas"), "PROGRAM.BAS");
  });
});
