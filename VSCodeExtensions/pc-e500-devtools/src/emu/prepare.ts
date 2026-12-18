// 本体の準備。e500dbg を起動して BASIC まで動かし（または状態ファイルを読み込み）、プログラムを RAM に書き込む。
import { ClientOptions, EmulatorClient } from "./client";
import { hex5, Program } from "./program";
import { L } from "../l10n";

/** 本体の起動の設定。 */
export interface MachineConfig extends ClientOptions {
  /** ROM イメージのファイル（256 KB か 384 KB）。 */
  readonly rom: string;
  /** 内蔵 RAM の容量（KB）。PC-E500 は 32。 */
  readonly ram: number;
  /** エミュレータの状態ファイル（*.e500state）。あれば、初期化する代わりにここから始める。 */
  readonly state?: string;
}

/**
 * e500dbg を起動し、本体を BASIC の RUN モードの入力待ちにする。状態ファイルがあれば、その状態にする。
 * @param config 起動の設定。
 * @param log 途中の様子を 1 行ずつ受け取る関数。
 * @returns 準備のできた本体との接続。使い終わったら dispose する。
 * @throws 起動か準備に失敗したとき（e500dbg は終わらせる）。
 */
export async function startMachine(
  config: MachineConfig,
  log: (text: string) => void = () => undefined,
): Promise<EmulatorClient> {
  const client = new EmulatorClient(config);
  try {
    const info = await client.open(config.rom, config.ram);
    log(
      L(
        `ROM Ver.${info.romVersion}（${info.romKB}KB）、内蔵 RAM ${info.internalKB}KB`,
        `ROM Ver.${info.romVersion} (${info.romKB}KB), internal RAM ${info.internalKB}KB`,
      ),
    );
    if (config.state) {
      await client.loadStateFile(config.state);
      log(
        L(
          `状態ファイルから開始: ${config.state}（内蔵 RAM ${client.info!.internalKB}KB）`,
          `Started from the state file: ${config.state} (internal RAM ${client.info!.internalKB}KB)`,
        ),
      );
    } else {
      await client.boot();
      log(L("初期化して BASIC の RUN モードにしました。", "Initialized and put BASIC in RUN mode."));
    }
    return client;
  } catch (error) {
    client.dispose();
    throw error;
  }
}

/**
 * 機械語エリアを確保する。確保できなくても失敗にはせず、記録に残す。エミュレータの「そのまま読み込む」と同じで、
 * プログラムは動くが、BASIC に上書きされることがある。
 * @param client 本体との接続。
 * @param size 大きさ（バイト）。
 * @param log 結果を受け取る関数。
 */
async function reserveArea(client: EmulatorClient, size: number, log: (text: string) => void): Promise<void> {
  try {
    const reserved = await client.reserve(size);
    log(
      L(
        `機械語エリアを ${size.toString(16).toUpperCase()}h バイト確保しました（${hex5(reserved.start)}〜BFBFF）。`,
        `Reserved ${size.toString(16).toUpperCase()}h bytes for machine code (${hex5(reserved.start)}-BFBFF).`,
      ),
    );
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    log(
      L(
        `機械語エリアを ${size.toString(16).toUpperCase()}h バイト確保できませんでした（${why}）。` +
          "BASIC の空き領域にそのまま書き込みます。BASIC のプログラムや変数で上書きされることがあります。ORG を BFC00h に近づけると確保できます。",
        `Could not reserve ${size.toString(16).toUpperCase()}h bytes for machine code (${why}). ` +
          "Writing it into BASIC's free space as it is, where the BASIC program or variables may overwrite it. An ORG closer to BFC00h can be reserved.",
      ),
    );
  }
}

/**
 * プログラムを RAM に書き込む。機械語エリアに入るプログラムなら、足りないときは先に確保する。
 * @param client 本体との接続。BASIC の入力待ちで止まっていること。
 * @param program アセンブルしたプログラム。
 * @param log 途中の様子を 1 行ずつ受け取る関数。
 * @throws プログラムが空か、書き込む所が RAM でないとき。
 */
export async function loadProgram(
  client: EmulatorClient,
  program: Program,
  log: (text: string) => void = () => undefined,
): Promise<void> {
  if (program.binary.length === 0) {
    throw new Error(
      L("プログラムが空です（出力されるバイトがありません）。", "The program is empty (it puts out no bytes)."),
    );
  }

  const size = program.areaSize(client.info?.internalKB ?? 32);
  if (size !== undefined) {
    const area = await client.area();
    if (!area || area.start > program.origin) await reserveArea(client, size, log);
  }

  try {
    await client.write(program.origin, program.binary);
  } catch (error) {
    throw new Error(
      L(
        `${hex5(program.origin)}〜${hex5(program.end - 1)} に書き込めません。RAM の範囲（内蔵 RAM または RAM カード）に ORG してください。`,
        `Cannot write to ${hex5(program.origin)}-${hex5(program.end - 1)}. ORG the program in RAM (internal RAM or a RAM card).`,
      ),
    );
  }
  log(
    L(
      `${hex5(program.origin)}〜${hex5(program.end - 1)} に ${program.binary.length} バイト書き込みました。`,
      `Wrote ${program.binary.length} bytes to ${hex5(program.origin)}-${hex5(program.end - 1)}.`,
    ),
  );
}

/**
 * 機械語を呼ぶ BASIC の行を作る。
 * @param address 呼ぶアドレス。
 * @returns CALL 文。すべての文字をキーで打てるように、アドレスは 10 進で書く。
 */
export function basicCall(address: number): string {
  return `CALL ${address}`;
}
