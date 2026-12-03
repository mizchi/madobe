import type { ActionOutcome, ActionRequest, AppId, NodeId, TreeUpdate } from '../protocol.ts';

/** アプリは view を知らない。P1 を出し、P2 を受けるだけ。 */
export interface App {
  /** 窓の id (同じアプリを複数開くと、窓ごとに違う id になる) */
  id: AppId;
  /** Follow updates at the bottom, while allowing the user to scroll back. */
  followScrollEnd?: boolean;
  /** Maximum width of the app's content in a wide window. */
  contentWidth?: number;
  start(emit: (u: TreeUpdate) => void): void;
  onAction(req: ActionRequest): void | ActionOutcome | Promise<void | ActionOutcome>;
  /** External windows may acknowledge a close asynchronously before the shell removes them. */
  requestClose?(): boolean;
  onLocaleChange?(): void;
  /** 窓を閉じるとき (後片付け) */
  stop?(): void;
  /**
   * P2': 格子で描くノード (role log の端末の画面) に、窓の中で使える大きさを桁と行で知らせる。
   * px ではなく格子の単位で渡すので、アプリは字の大きさも窓の配置も知らなくてよい
   */
  onResize?(node: NodeId, cols: number, rows: number): void;
}
