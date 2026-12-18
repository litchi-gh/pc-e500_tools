// 編集中の LCD の絵。ドット、読んだときのファイルの中身、保存で書くものを持つ。VS Code の API は使わない。
import { decodeLcd, encode, formatOf, HEIGHT, LcdFormat, partnerPath, sameDots, WIDTH } from "./lcdFile";

/** 保存するときのファイルの読み書き。エディタが VS Code のものを渡す。 */
export interface LcdFiles {
  /**
   * ファイルを読む。
   * @param path ファイルのパス。
   * @returns 中身。ファイルがなければ undefined。
   */
  read(path: string): Promise<Uint8Array | undefined>;
  /**
   * ファイルを書く。
   * @param path ファイルのパス。
   * @param bytes 中身。
   */
  write(path: string, bytes: Uint8Array): Promise<void>;
}

/**
 * 保存したときに、同じ名前のもう片方のファイル（.lcd と .pixels）をどうしたか。
 * none はすることがなかった、written は同じ絵に書き換えた、different は別の絵だったので残した。
 */
export type PartnerResult = "none" | "written" | "different";

/** 編集中の LCD の絵 1 枚。 */
export class LcdPicture {
  /** いまの絵。1 ドット 1 バイト（0 か 1）で、上の行から順。 */
  dots: Uint8Array = new Uint8Array(WIDTH * HEIGHT);
  /** 保存するときの形式。 */
  format: LcdFormat;
  /** LCD の絵でないファイルを開いたときの、ファイルの大きさ（バイト）。このときは編集も保存もできない。 */
  wrongSize: number | undefined;
  /** 最後に読んだか書いたときの、ファイルの中身。 */
  private disk: Uint8Array = new Uint8Array(0);
  /** そのファイルの絵。 */
  private savedDots: Uint8Array = this.dots;

  /**
   * 空の絵を作る。
   * @param path ファイルのパス。形式を名前から決める。
   */
  constructor(readonly path: string) {
    this.format = formatOf(path);
  }

  /** いまの絵が、ファイルを読み直す前のものか。true なら、保存するときに上書きしてよいか聞く。 */
  private stale = false;

  /** 保存していない変更があるか。 */
  get dirty(): boolean {
    return !sameDots(this.dots, this.savedDots);
  }

  /**
   * ファイルの中身を受け取る。空のファイルは、何も描いていない絵として読む。
   * LCD の絵でなければ、wrongSize に大きさを入れ、絵は変えない。
   * @param bytes ファイルの中身。
   * @param keep いまの絵を残し、ファイルの中身だけを覚えるか（保存したあと）。
   */
  load(bytes: Uint8Array, keep = false): void {
    const picture =
      bytes.length === 0 ? { format: formatOf(this.path), dots: new Uint8Array(WIDTH * HEIGHT) } : decodeLcd(bytes);
    this.disk = Uint8Array.from(bytes);
    this.stale = false;
    this.wrongSize = picture ? undefined : bytes.length;
    if (!picture) return;
    this.format = picture.format;
    this.savedDots = picture.dots;
    if (!keep) this.dots = Uint8Array.from(picture.dots);
  }

  /**
   * ファイルが、最後に読んだか書いたときのままか。
   * @param bytes いまのファイルの中身。
   * @returns 同じなら true。中身がないときと、いまの絵が読み直す前のものに戻っているときは false。
   */
  isDisk(bytes: Uint8Array | undefined): boolean {
    return (
      !this.stale &&
      bytes !== undefined &&
      bytes.length === this.disk.length &&
      bytes.every((b, i) => b === this.disk[i])
    );
  }

  /** ファイルを読み直す前の絵に戻した（元に戻す、やり直す）ことを覚える。次の保存で上書きしてよいか聞く。 */
  forgetDisk(): void {
    this.stale = true;
  }

  /**
   * VS Code の自動退避に書く文字を作る。
   * @returns いまの絵と、元のファイルの中身を入れた JSON。
   */
  backup(): string {
    return JSON.stringify({
      dots: Buffer.from(this.dots).toString("base64"),
      disk: Buffer.from(this.disk).toString("base64"),
    });
  }

  /**
   * 自動退避した絵を戻す。
   * @param text backup が作った文字。
   * @returns 戻せたら true。形が違うか、元のファイルが LCD の絵でなければ false。
   */
  restore(text: string): boolean {
    let kept: { dots?: unknown; disk?: unknown };
    try {
      kept = JSON.parse(text) as typeof kept;
    } catch {
      return false;
    }
    if (typeof kept.dots !== "string" || typeof kept.disk !== "string") return false;
    const dots = Uint8Array.from(Buffer.from(kept.dots, "base64"), d => (d ? 1 : 0));
    if (dots.length !== WIDTH * HEIGHT) return false;
    this.load(Uint8Array.from(Buffer.from(kept.disk, "base64")));
    if (this.wrongSize !== undefined) return false;
    this.dots = dots;
    return true;
  }

  /**
   * いまの絵を保存するときの、ファイルの中身を返す。
   * @returns ファイルの中身。画面にないビットなどは、元のファイルの値を残す。
   */
  bytes(): Uint8Array {
    return encode(this.format, this.dots, this.disk);
  }

  /**
   * 絵を保存する。同じ名前のもう片方のファイル（.lcd と .pixels）は、保存の前に同じ絵だったときだけ一緒に書き換える。
   * @param files ファイルの読み書き。
   * @returns もう片方のファイルをどうしたか。
   */
  async save(files: LcdFiles): Promise<PartnerResult> {
    const partner = partnerPath(this.path);
    const other = partner && (await files.read(partner.path));
    const before = other && decodeLcd(other);

    const bytes = this.bytes();
    await files.write(this.path, bytes);
    const was = this.savedDots;
    this.load(bytes, true);

    if (!partner || !other || !before || before.format !== partner.format) return "none";
    if (sameDots(before.dots, this.dots)) return "none";
    if (!sameDots(before.dots, was)) return "different";
    await files.write(partner.path, encode(partner.format, this.dots, other));
    return "written";
  }
}
